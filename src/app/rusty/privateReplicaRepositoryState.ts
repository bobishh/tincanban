import { canonicalizeJson } from "../../domain/identity"
import { compareAndSwapLocal,readLocal,type LocalStatePlan } from "../../localDb"
import { withLocalStateWriteLock } from "../../localStateLock"
import { parsePrivateReplicaConfig } from "./blindReplicaConfig"
import type { PrivateReplicaConfig } from "../../product-replica/config"
import { assertReplicaState,type ReplicaState } from "@meta-uber/mesh-replication/replica-engine"
import { blindBytesLength,type BlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import { privateReplicaBinding } from "./privateReplicaBinding"
import { replicaCredentialOriginCondition } from "./replicaCredentialFreezeState"
import {
effectivePrivateReplicaConfigs,emptyPrivateReplicaState,
parsePrivateReplicaWire,
type PrivateReplicaState,type PrivateReplicaWire
} from "./privateReplicaPreferences"

export const stateKey = (owner: string) => `tincanban.private-replica-state.v2.${owner}`
export const scopeKey = (value: { origin: string; scopeId: string }) => `${value.origin}/${value.scopeId}`

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value as object) as object | null
  return prototype === Object.prototype || prototype === null
}

export function parseState(raw: string, owner: string): PrivateReplicaState {
  const value = JSON.parse(raw) as PrivateReplicaState
  const wire = parsePrivateReplicaWire(value)
  if (wire.personId !== owner || typeof value.actorId !== "string" || !value.progress || typeof value.progress !== "object" ||
    Array.isArray(value.progress)) throw new Error("Invalid private replica repository")
  const progress = validateProgress(value.progress, wire.entries)
  const state = { ...emptyPrivateReplicaState(owner, value.actorId), ...wire, progress }
  for (const config of effectivePrivateReplicaConfigs(state)) parsePrivateReplicaConfig(JSON.stringify(config), owner)
  validateReplicaBindings(state, owner)
  return state
}

function validateReplicaBindings(state: PrivateReplicaState, owner: string): void {
  for (const config of effectivePrivateReplicaConfigs(state)) {
    const progress = state.progress[scopeKey(config)]
    if (config.purpose === "identity" && progress?.replication && progress.revision === config.preferenceRevision) {
      assertReplicaState(progress.replication, privateReplicaBinding(owner, config))
    }
  }
}

function validateProgress(value: unknown, entries: PrivateReplicaState["entries"]): PrivateReplicaState["progress"] {
  if (!isPlainRecord(value)) throw new Error("Invalid private replica progress")
  const records = Object.entries(value)
  if (records.length > 128) throw new Error("Too many private replica progress records")
  const knownEntries = new Set(entries.map(scopeKey))
  const progress: PrivateReplicaState["progress"] = {}
  for (const [key, record] of records) {
    if (key.length > 4_352 || !knownEntries.has(key)) throw new Error("Invalid private replica progress scope")
    progress[key] = parseProgressRecord(record)
  }
  return progress
}

function parseProgressRecord(value: unknown): PrivateReplicaState["progress"][string] {
  if (!isPlainRecord(value) || Object.keys(value).length < 3 || Object.keys(value).length > 4 ||
    Object.keys(value).some(field => !["revision", "cursor", "lastUploaded", "replication"].includes(field))) {
    throw new Error("Invalid private replica progress fields")
  }
  const revision = value.revision
  const cursor = value.cursor
  const lastUploaded = value.lastUploaded
  if (!isProgressRevision(revision) || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0 ||
    typeof lastUploaded !== "string" || !(lastUploaded === "" || /^[A-Za-z0-9_-]{43}$/.test(lastUploaded))) {
    throw new Error("Invalid private replica progress")
  }
  const replication = value.replication === undefined ? undefined : parseStoredReplica(value.replication, cursor, lastUploaded)
  return { revision, cursor, lastUploaded, ...(replication ? { replication } : {}) }
}

function parseStoredReplica(value: unknown, cursor: number, lastUploaded: string): ReplicaState<BlindObject> {
  if (!isPlainRecord(value) || typeof value.binding !== "string") throw new Error("Invalid local replica progress")
  assertReplicaState<BlindObject>(value, value.binding)
  const state = value
  if (state.cursor !== cursor || state.lastUploaded !== lastUploaded) throw new Error("Divergent local replica progress")
  const pending = state.pending
  if (pending) {
    const object = pending.object
    if (!object || object.version !== 1 || typeof object.scopeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(object.scopeId) ||
      !Number.isSafeInteger(object.keyEpoch) || object.keyEpoch < 1 || blindBytesLength(object.nonce) !== 12 ||
      blindBytesLength(object.ciphertext) !== pending.bytes + 16) throw new Error("Invalid local encrypted outbox")
  }
  return state
}

export function matchingConfig(state: PrivateReplicaState, config: PrivateReplicaConfig): PrivateReplicaConfig {
  const normalized = parsePrivateReplicaConfig(JSON.stringify(config), state.personId)
  const selected = effectivePrivateReplicaConfigs(state).find(value => scopeKey(value) === scopeKey(normalized) &&
    (value.purpose ?? "workspace") === (normalized.purpose ?? "workspace"))
  if (!selected || privateReplicaBinding(state.personId, selected) !== privateReplicaBinding(state.personId, normalized)) {
    throw new Error("Rusty credential revision changed during replication")
  }
  return selected
}

function isProgressRevision(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 8_192 &&
    value.split("|").every(part => /^[A-Za-z0-9:_-]{1,128}:[1-9]\d*$/.test(part))
}

export function serialize(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error("Invalid private replica value")
  return text
}

export function changedCredentialOrigins(previous: PrivateReplicaWire["entries"], next: PrivateReplicaWire["entries"]): string[] {
  const before = new Map(previous.map(entry => [scopeKey(entry), canonicalizeJson(entry)]))
  const after = new Map(next.map(entry => [scopeKey(entry), canonicalizeJson(entry)]))
  return [...new Set([...previous, ...next].filter(entry => before.get(scopeKey(entry)) !== after.get(scopeKey(entry)))
    .map(entry => entry.origin))]
}

export async function mutate(owner: string, change: (current: PrivateReplicaState) => PrivateReplicaState,
  ensureIdentity: () => void = () => {}, preconditions: LocalStatePlan["conditions"] = []): Promise<PrivateReplicaState> {
  if (!owner || owner.length > 128) throw new Error("Invalid private replica identity")
  return withLocalStateWriteLock(stateKey(owner), async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      ensureIdentity()
      const key = stateKey(owner), raw = await readLocal(key)
      const current = raw === null ? emptyPrivateReplicaState(owner, crypto.randomUUID()) : parseState(raw, owner)
      const previousEntries = structuredClone(current.entries)
      const next = change(current)
      const encoded = JSON.stringify(next)
      parseState(encoded, owner)
      const freezes = await Promise.all(changedCredentialOrigins(previousEntries, next.entries)
        .map(origin => replicaCredentialOriginCondition(owner, origin)))
      ensureIdentity()
      if (await compareAndSwapLocal({ conditions: [{ key, value: raw }, ...preconditions, ...freezes],
        writes: encoded === raw ? [] : [{ key, value: encoded }] }, ensureIdentity)) {
        return parseState(encoded, owner)
      }
    }
    throw new Error("Private replica state changed repeatedly; retry required")
  })
}

export async function read(owner: string): Promise<PrivateReplicaState> {
  const raw = await readLocal(stateKey(owner))
  if (!raw) return mutate(owner, state => state)
  return parseState(raw, owner)
}
