import { samePrivateReplicaConflictSource } from "./privateReplicaConflictSource"
import { ReplicaProgressConflictError } from "./replicationErrors"
import { canonicalizeJson } from "../../domain/identity"
import { compareAndSwapLocal,readLocal,type LocalStatePlan } from "../../localDb"
import { withLocalStateWriteLock } from "../../localStateLock"
import { parsePrivateReplicaConfig } from "./blindReplicaConfig"
import type { BlindReplicaConfig,IdentityReplicaConfig,PrivateReplicaConfig } from "../../product-replica/config"
import { emptyReplicaState,parseReplicaState,type ReplicaState } from "@meta-uber/mesh-replication/replica-engine"
import { type BlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import { privateReplicaBinding } from "./privateReplicaBinding"
import { replicaCredentialFreezeCondition,replicaCredentialOriginCondition,type ReplicaCredentialFreeze } from "./replicaCredentialFreezeState"
import { replicaCredentialFreezeKey } from "./replicaCredentialFreezeState"
import { parseReplicaCredentialConflictFreeze,type ReplicaCredentialConflictFreeze } from "./replicaCredentialConflictFreeze"
import { assertRetainsReplicaContentKeys } from "./replicaContentKeys"
import { verifyRustyStorageReceipt as verifyBlindReceipt, type RustyStorageReceipt as BlindReceipt } from "@meta-uber/mesh-replication/rusty-replica"
import {
changeReplicaPreference,effectiveIdentityReplicaConfigs,effectivePrivateReplicaConfigs,effectiveReplicaConfigs,mergePrivateReplicaState,
parsePrivateReplicaWire,portableReplicaState,replicaPreferenceConflicts,
emptyPrivateReplicaState,type PrivateReplicaState,type PrivateReplicaWire
} from "./privateReplicaPreferences"
export { privateReplicaBinding } from "./privateReplicaBinding"

import { stateKey,scopeKey,isPlainRecord,parseState,matchingConfig,serialize,changedCredentialOrigins,mutate,read } from "./privateReplicaRepositoryState"
export { stateKey as privateReplicaStateStorageKey } from "./privateReplicaRepositoryState"

export async function getReplicaConfigurations(owner: string): Promise<BlindReplicaConfig[]> { return effectiveReplicaConfigs(await read(owner)) }
export async function getPrivateReplicaConfigurations(owner: string): Promise<PrivateReplicaConfig[]> {
  return effectivePrivateReplicaConfigs(await read(owner))
}
export async function getIdentityReplicaConfigurations(owner: string): Promise<IdentityReplicaConfig[]> {
  return effectiveIdentityReplicaConfigs(await read(owner), owner)
}
export async function exportPrivateReplicaState(owner: string) { return portableReplicaState(await read(owner)) }
export async function getReplicaPreferenceConflicts(owner: string) { return replicaPreferenceConflicts(await read(owner)) }
export type PrivateReplicaConflictSummary = { origin: string; scopeId: string; workspaceIds: string[]; identityState: boolean }
export async function getPrivateReplicaConflictSummaries(owner: string): Promise<PrivateReplicaConflictSummary[]> {
  return conflictSummaries(await read(owner))
}

/** Resolve connections and conflicts from the same local snapshot, without creating a catalog. */
export function parsePrivateReplicaInventory(owner: string, raw: string | null) {
  if (raw === null) return { configurations: [], conflicts: [] }
  const state = parseState(raw, owner)
  return { configurations: effectivePrivateReplicaConfigs(state), conflicts: conflictSummaries(state) }
}

function conflictSummaries(state: PrivateReplicaState): PrivateReplicaConflictSummary[] {
  const conflicts = new Set(replicaPreferenceConflicts(state).map(scopeKey))
  return state.entries.filter(entry => conflicts.has(scopeKey(entry))).map(entry => ({ origin: entry.origin, scopeId: entry.scopeId,
    workspaceIds: [...new Set(entry.operations.flatMap(operation => operation.config && operation.config.purpose !== "identity"
      ? [operation.config.workspaceId] : []))].sort(),
    identityState: entry.operations.some(operation => operation.purpose === "identity") }))
}

export type PrivateReplicaConflictCapture = {
  sourceWire: PrivateReplicaWire
  sourceRevision: string
  previousVariants: PrivateReplicaConfig[]
  progress?: ReplicaState<BlindObject>
  progressConfig?: PrivateReplicaConfig
  progressRecord?: PrivateReplicaState["progress"][string]
  sourceConditions: LocalStatePlan["conditions"]
}

function progressKeyHistory(fields: unknown[]): Record<string, unknown> {
  const history: Record<string, unknown> = {}
  for (const extra of fields.slice(12)) {
    if (!isPlainRecord(extra) || Object.keys(extra).length !== 1) throw new Error("Invalid original replica key history")
    const name = Object.keys(extra)[0]!
    if (!["historicalContentKeys", "historicalContentKeyVariants"].includes(name) || Object.hasOwn(history, name)) {
      throw new Error("Invalid original replica key history")
    }
    history[name] = extra[name]
  }
  return history
}

function modernProgressConfig(owner: string, origin: string, scopeId: string, fields: unknown[],
  record: PrivateReplicaState["progress"][string]): PrivateReplicaConfig {
  if (fields.length < 12 || fields.length > 14 || fields[3] !== origin || fields[4] !== scopeId ||
      (fields[1] !== "workspace" && fields[1] !== "identity")) throw new Error("Original replica scope binding changed")
  return parsePrivateReplicaConfig(JSON.stringify({ purpose: fields[1], ...(fields[1] === "identity"
    ? { personId: fields[2] } : { workspaceId: fields[2] }), origin, scopeId, keyEpoch: fields[5], policyRevision: fields[6],
    servicePublicKey: fields[7], readToken: fields[8], writeToken: fields[9], contentKey: fields[10], preferenceRevision: fields[11],
    ...progressKeyHistory(fields), cursor: record.cursor, lastUploaded: record.lastUploaded }), owner)
}

function configFromProgressBinding(owner: string, origin: string, scopeId: string,
  record: PrivateReplicaState["progress"][string]): PrivateReplicaConfig {
  const binding = record.replication?.binding
  if (!binding) throw new Error("Original replica credential binding is missing")
  const parsed: unknown = JSON.parse(binding)
  if (!Array.isArray(parsed) || parsed[0] !== owner) throw new Error("Original replica identity binding changed")
  const fields: unknown[] = parsed
  const config = modernProgressConfig(owner, origin, scopeId, fields, record)
  if (privateReplicaBinding(owner, config) !== binding) throw new Error("Noncanonical original replica binding")
  if (config.preferenceRevision !== record.revision) throw new Error("Original replica progress revision changed")
  return config
}

function conflictEntry(state: PrivateReplicaState, origin: string, scopeId: string, frozen = false) {
  const entry = state.entries.find(entry => entry.origin === origin && entry.scopeId === scopeId)
  if (!entry || (!frozen && !replicaPreferenceConflicts(state).some(entry => entry.origin === origin && entry.scopeId === scopeId)) ||
    entry.operations.some(operation => !operation.config || operation.config.removalPending)) {
    throw new Error("An unresolved active credential conflict without a writer upgrade is required")
  }
  return entry
}

function assertCapturedPending(progress: ReplicaState<BlindObject> | undefined, scopeId: string, config: PrivateReplicaConfig | undefined): void {
  if (progress?.pending && (progress.pending.object.scopeId !== scopeId || progress.pending.object.keyEpoch > config!.keyEpoch)) {
    throw new Error("Original outbox encrypted resource binding changed")
  }
}

async function assertFrozenConflictSource(owner: string, origin: string, scopeId: string, sourceWire: PrivateReplicaWire,
  frozen: ReplicaCredentialConflictFreeze): Promise<void> {
  const saved = await readLocal(await replicaCredentialFreezeKey(owner, origin))
  const expected = parseReplicaCredentialConflictFreeze(frozen, owner, origin)
  if (!saved || expected.scopeId !== scopeId || canonicalizeJson(parseReplicaCredentialConflictFreeze(saved, owner, origin)) !== canonicalizeJson(expected) ||
    canonicalizeJson(expected.proposal.sourceWire) !== canonicalizeJson(sourceWire)) throw new Error("Frozen conflict source changed")
}

/** Capture one physical outbox, including its original binding even if causal preferences no longer select it. */
export async function capturePrivateReplicaConflict(owner: string, origin: string, scopeId: string,
  frozen?: ReplicaCredentialConflictFreeze): Promise<PrivateReplicaConflictCapture> {
  await read(owner)
  const raw = await readLocal(stateKey(owner))
  if (raw === null) throw new Error("Private replica source changed during conflict capture")
  const state = parseState(raw, owner), sourceWire = portableReplicaState(state)
  if (frozen) await assertFrozenConflictSource(owner, origin, scopeId, sourceWire, frozen)
  const entry = conflictEntry(state, origin, scopeId, Boolean(frozen))
  const previousVariants = entry.operations.map(operation => ({ ...structuredClone(operation.config!),
    preferenceRevision: `${operation.dot.actorId}:${operation.dot.counter}` }))
  const progressRecord = state.progress[scopeKey(entry)]
  const progressConfig = progressRecord?.replication ? configFromProgressBinding(owner, origin, scopeId, progressRecord) : undefined
  const progress = progressConfig && progressRecord?.replication
    ? parseReplicaState<BlindObject>({ ...progressRecord.replication, binding: privateReplicaBinding(owner, progressConfig) }, privateReplicaBinding(owner, progressConfig)) : undefined
  assertCapturedPending(progress, scopeId, progressConfig)
  return { sourceWire, sourceRevision: canonicalizeJson([sourceWire.personId, sourceWire.clock, entry]), previousVariants,
    ...(progressRecord ? { progressRecord: structuredClone(progressRecord) } : {}), ...(progress ? { progress, progressConfig } : {}),
    sourceConditions: [{ key: stateKey(owner), value: raw }] }
}

function assertOriginalReceipt(receipt: BlindReceipt | undefined, revision: number, generation: number): asserts receipt is BlindReceipt {
  if (!receipt || !Number.isSafeInteger(receipt.payload.policyRevision) || receipt.payload.policyRevision < 1 ||
    receipt.payload.policyRevision > revision || generation === Number.MAX_SAFE_INTEGER) {
    throw new Error("Signed original outbox confirmation is required")
  }
}

async function assertConflictOutboxDrained(capture: PrivateReplicaConflictCapture, replacement: PrivateReplicaConfig,
  drained: { progress?: ReplicaState<BlindObject>; receipt?: BlindReceipt }): Promise<void> {
  const original = capture.progress, pending = original?.pending
  let expected = original && structuredClone(original)
  if (pending && (replacement.purpose === "identity" || drained.receipt)) {
    const receipt = drained.receipt
    assertOriginalReceipt(receipt, replacement.policyRevision, original!.generation)
    await verifyBlindReceipt(receipt, { ...replacement, policyRevision: receipt.payload.policyRevision }, pending.object, pending.requestId)
    expected = { ...original!, generation: original!.generation + 1, lastUploaded: pending.hash,
      ...(pending.revision === undefined ? {} : { uploadedRevision: pending.revision }),
      ...(pending.identity === undefined ? {} : { contentIdentity: pending.identity }) }
    delete expected.pending
  } else if (drained.receipt) throw new Error("Recovery manufactured an original outbox receipt")
  if (canonicalizeJson(expected ?? null) !== canonicalizeJson(drained.progress ?? null)) throw new Error("Original outbox drain progress changed")
}

function installRecoveredProgress(next: PrivateReplicaState, owner: string, config: IdentityReplicaConfig,
  capture: PrivateReplicaConflictCapture, prior: ReplicaState<BlindObject> | undefined): void {
  const cursor = prior?.cursor ?? capture.progressRecord?.cursor ?? 0
  if (prior?.generation === Number.MAX_SAFE_INTEGER) throw new Error("Replica generation is exhausted")
  // A receipt under the previous key cannot confirm a snapshot under the replacement key.
  const replication = { ...emptyReplicaState<BlindObject>(privateReplicaBinding(owner, config), cursor, ""), generation: prior ? prior.generation + 1 : 0 }
  next.progress[scopeKey(config)] = { revision: config.preferenceRevision!, cursor, lastUploaded: "", replication }
}

/** Only exact signed drain evidence permits replacing conflicting credentials; activation never fabricates a new outbox. */
export async function planPrivateReplicaConflictActivation(owner: string, capture: PrivateReplicaConflictCapture,
  replacement: PrivateReplicaConfig, drained: { progress?: ReplicaState<BlindObject>; receipt?: BlindReceipt },
  freeze: ReplicaCredentialConflictFreeze): Promise<{ config: PrivateReplicaConfig; plan: LocalStatePlan }> {
  capture = structuredClone(capture); replacement = structuredClone(replacement); drained = structuredClone(drained)
  freeze = parseReplicaCredentialConflictFreeze(freeze, owner, replacement.origin)
  const current = await capturePrivateReplicaConflict(owner, replacement.origin, replacement.scopeId, freeze)
  if (!samePrivateReplicaConflictSource(current, capture) || canonicalizeJson(capture.sourceWire) !== canonicalizeJson(freeze.proposal.sourceWire) ||
    capture.sourceRevision !== freeze.proposal.sourceRevision || canonicalizeJson(replacement) !== canonicalizeJson(freeze.proposal.next)) {
    throw new Error("Credential recovery source or exact proposal changed")
  }
  const freezeKey = await replicaCredentialFreezeKey(owner, replacement.origin), frozenRaw = await readLocal(freezeKey)
  if (!frozenRaw || canonicalizeJson(parseReplicaCredentialConflictFreeze(frozenRaw, owner, replacement.origin)) !== canonicalizeJson(freeze)) {
    throw new Error("Credential conflict freeze changed before activation")
  }
  for (const previous of [...capture.previousVariants, ...(capture.progressConfig ? [capture.progressConfig] : [])]) {
    assertRetainsReplicaContentKeys(previous, replacement)
  }
  await assertConflictOutboxDrained(capture, replacement, drained)
  const stateRaw = current.sourceConditions.find(condition => condition.key === stateKey(owner))?.value
  if (!stateRaw) throw new Error("Exact private replica source is missing")
  const next = changeReplicaPreference(parseState(stateRaw, owner), replacement)
  const config = effectivePrivateReplicaConfigs(next).find(value => scopeKey(value) === scopeKey(replacement))
  if (!config?.preferenceRevision) throw new Error("Credential conflict recovery did not select one causal successor")
  if (config.purpose === "identity") installRecoveredProgress(next, owner, config, capture, drained.progress)
  const encoded = JSON.stringify(next)
  parseState(encoded, owner)
  const activated = effectivePrivateReplicaConfigs(next).find(value => scopeKey(value) === scopeKey(config))!
  return { config: activated, plan: { conditions: [...current.sourceConditions, { key: freezeKey, value: frozenRaw }],
    writes: [{ key: stateKey(owner), value: encoded }] } }
}

export async function setReplicaPreference(owner: string, config: PrivateReplicaConfig, removed = false,
  expectedBinding?: string | null) {
  const checked = parsePrivateReplicaConfig(serialize(config), owner)
  const freeze = await replicaCredentialFreezeCondition(owner, checked)
  const before = await read(owner)
  const after = await mutate(owner, state => {
    if (expectedBinding !== undefined) {
      const selected = effectivePrivateReplicaConfigs(state).find(value => scopeKey(value) === scopeKey(checked))
      if ((selected ? privateReplicaBinding(owner, selected) : null) !== expectedBinding) throw new ReplicaProgressConflictError()
      if (!selected) {
        const entry = state.entries.find(value => scopeKey(value) === scopeKey(checked))
        if (entry) return state
      }
    }
    return reconcileReplicaProgress(state, changeReplicaPreference(state, checked, removed))
  }, undefined, [freeze])
  return canonicalizeJson(portableReplicaState(before)) !== canonicalizeJson(portableReplicaState(after))
}

export async function receivePrivateReplicaState(owner: string, incoming: unknown) {
  const wire = parsePrivateReplicaWire(incoming)
  if (wire.personId !== owner) throw new Error("Private replica identity mismatch")
  const before = await read(owner)
  await withLocalStateWriteLock(stateKey(owner), async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await compareAndSwapLocal(await planPrivateReplicaImport(owner, wire))) return
    }
    throw new Error("Private replica import changed repeatedly; retry required")
  })
  const after = await read(owner)
  return canonicalizeJson(portableReplicaState(before)) !== canonicalizeJson(portableReplicaState(after))
}

function identityStorageContext(config: IdentityReplicaConfig): string {
  return canonicalizeJson([config.personId, config.origin, config.scopeId, config.keyEpoch, config.servicePublicKey,
    config.contentKey, config.readToken, config.writeToken, config.removalPending ?? false])
}

/** Policy updates may move an Identity outbox to the equivalent current credential. */
function reconcileReplicaProgress(previous: PrivateReplicaState, next: PrivateReplicaState): PrivateReplicaState {
  const configurations = effectiveIdentityReplicaConfigs(next, next.personId)
  for (const config of effectiveIdentityReplicaConfigs(previous, previous.personId)) {
    const key = scopeKey(config)
    const progress = previous.progress[key]
    const updated = configurations.find(value => scopeKey(value) === key)
    if (!progress || progress.revision !== config.preferenceRevision || !updated || updated.preferenceRevision === config.preferenceRevision) continue
    if (identityStorageContext(config) !== identityStorageContext(updated) || updated.policyRevision < config.policyRevision) {
      if (progress.replication?.pending) throw new Error("Pending Identity Rusty outbox requires explicit credential migration")
      continue
    }
    const replication = progress.replication ? { ...progress.replication, binding: privateReplicaBinding(previous.personId, updated),
      generation: progress.replication.generation + 1 } : undefined
    next.progress[key] = { ...progress, revision: updated.preferenceRevision!, ...(replication ? { replication } : {}) }
  }
  return next
}

export async function getPrivateReplicaProgress(owner: string, config: IdentityReplicaConfig,
  maintenance?: ReplicaCredentialFreeze): Promise<ReplicaState<BlindObject>> {
  if (config.purpose !== "identity") throw new Error("Workspace progress belongs to WorkspaceEngine")
  await replicaCredentialFreezeCondition(owner, config, maintenance)
  const state = await read(owner)
  const selected = matchingConfig(state, config)
  return selectedReplicaProgress(owner, selected, state.progress[scopeKey(config)])
}

export async function assertPrivateReplicaConfigCurrent(owner: string, config: PrivateReplicaConfig): Promise<void> {
  await replicaCredentialFreezeCondition(owner, config)
  matchingConfig(await read(owner), config)
}

function selectedReplicaProgress(owner: string, selected: PrivateReplicaConfig,
  saved: PrivateReplicaState["progress"][string] | undefined): ReplicaState<BlindObject> {
  const binding = privateReplicaBinding(owner, selected)
  // The repository detached this record by parsing storage and already checked its active binding.
  if (saved && saved.revision === selected.preferenceRevision) return saved.replication ?? emptyReplicaState(binding, selected.cursor, selected.lastUploaded)
  return resumeSelectedReplicaProgress(owner, selected, saved)
}

/** Causal settings may outlive their local progress revision; its physical CAS generation never resets. */
function storageContext(config: PrivateReplicaConfig): string {
  return canonicalizeJson([config.purpose ?? "workspace", config.purpose === "identity" ? config.personId : config.workspaceId,
    config.origin, config.scopeId, config.keyEpoch, config.servicePublicKey, config.contentKey,
    config.readToken, config.writeToken, config.removalPending ?? false])
}

function compatibleScopePolicy(previous: PrivateReplicaConfig, next: PrivateReplicaConfig): boolean {
  return next.policyRevision >= previous.policyRevision
}

function resumeSelectedReplicaProgress(owner: string, selected: PrivateReplicaConfig,
  saved: PrivateReplicaState["progress"][string] | undefined): ReplicaState<BlindObject> {
  const binding = privateReplicaBinding(owner, selected), previous = saved?.replication
  if (!previous) return emptyReplicaState(binding, selected.cursor, selected.lastUploaded)
  let original: PrivateReplicaConfig | undefined
  try { original = configFromProgressBinding(owner, selected.origin, selected.scopeId, saved!) }
  catch { /* An unsupported binding cannot supply an acknowledgment or an outbox to this writer. */ }
  if (original && storageContext(original) === storageContext(selected) && compatibleScopePolicy(original, selected)) {
    return parseReplicaState<BlindObject>({ ...previous, binding }, binding)
  }
  if (previous.pending) throw new Error("Pending Rusty outbox requires explicit credential migration")
  return { ...emptyReplicaState<BlindObject>(binding), generation: previous.generation }
}

/** Prepare a portable private-state merge against the one authoritative record; never writes during planning. */
export async function planPrivateReplicaImport(owner: string, incoming: unknown): Promise<LocalStatePlan> {
  const incomingSnapshot = structuredClone(incoming)
  const wire = parsePrivateReplicaWire(incomingSnapshot)
  if (wire.personId !== owner) throw new Error("Private replica identity mismatch")

  const stateRaw = await readLocal(stateKey(owner))
  const state = stateRaw === null ? emptyPrivateReplicaState(owner, crypto.randomUUID()) : parseState(stateRaw, owner)
  const originalEntries = state.entries
  const next = reconcileReplicaProgress(state, mergePrivateReplicaState(state, wire))
  const changedOrigins = changedCredentialOrigins(originalEntries, next.entries)
  const freezes = await Promise.all(changedOrigins.map(origin => replicaCredentialOriginCondition(owner, origin)))
  const encoded = JSON.stringify(next)
  parseState(encoded, owner)
  return {
    conditions: [{ key: stateKey(owner), value: stateRaw }, ...freezes],
    writes: encoded === stateRaw ? [] : [{ key: stateKey(owner), value: encoded }],
  }
}

function installActivatedResourceProgress(next: PrivateReplicaState, owner: string, selected: IdentityReplicaConfig,
  progress: PrivateReplicaState["progress"][string] | undefined): void {
    const activated = effectivePrivateReplicaConfigs(next).find(config => scopeKey(config) === scopeKey(selected))
    if (!activated?.preferenceRevision) throw new Error("Credential activation produced a conflict")
    const binding = privateReplicaBinding(owner, activated)
    const previousReplica = progress?.replication
    if (previousReplica?.generation === Number.MAX_SAFE_INTEGER) throw new Error("Replica generation is exhausted")
    const replication = { ...emptyReplicaState<BlindObject>(binding, progress?.cursor ?? selected.cursor, ""),
      generation: previousReplica ? previousReplica.generation + 1 : 0 }
    next.progress[scopeKey(selected)] = { revision: activated.preferenceRevision, cursor: replication.cursor, lastUploaded: "", replication }
}

function activateFrozenResource(owner: string, state: PrivateReplicaState, next: PrivateReplicaState,
  current: PrivateReplicaConfig[], resource: ReplicaCredentialFreeze["resources"][number], revision: number | undefined): PrivateReplicaState {
    const previous = resource.previous
    const selected = current.find(config => scopeKey(config) === scopeKey(previous))
    if (!selected || privateReplicaBinding(owner, selected) !== privateReplicaBinding(owner, previous)) throw new Error("Frozen credential policy revision changed")
    if (!Number.isSafeInteger(revision) || revision! <= previous.policyRevision) throw new Error("Confirmed scope policy did not advance")
    const progress = state.progress[scopeKey(previous)]
    if (progress && progress.revision !== selected.preferenceRevision || progress?.replication?.pending) {
      throw new Error("Pending or changed Rusty outbox prevents credential activation")
    }
    const replacement: PrivateReplicaConfig = { ...resource.next, policyRevision: revision! }
    next = changeReplicaPreference(next, replacement)
    if (previous.purpose === "identity") installActivatedResourceProgress(next, owner, previous, progress)
    return next
}

/** A verified transition activates every captured scope together; old outboxes must already be acknowledged. */
export async function planReplicaCredentialActivation(owner: string, pending: ReplicaCredentialFreeze,
  revisions: Record<string, number>): Promise<{ plan: LocalStatePlan; configs: PrivateReplicaConfig[] }> {
  pending = structuredClone(pending)
  revisions = structuredClone(revisions)
  if (pending.personId !== owner || Object.keys(revisions).length !== pending.resources.length) throw new Error("Credential activation must cover every frozen scope")
  await read(owner)
  const raw = await readLocal(stateKey(owner))
  if (raw === null) throw new Error("Previous credentials changed during the frozen transition")
  const state = parseState(raw, owner)
  const current = effectivePrivateReplicaConfigs(state).filter(config => config.origin === pending.origin)
  if (current.length !== pending.resources.length) throw new Error("Frozen scope set changed before activation")
  let next = structuredClone(state)
  const freezes: LocalStatePlan["conditions"] = []
  for (const resource of pending.resources) {
    freezes.push(await replicaCredentialFreezeCondition(owner, resource.previous, pending))
    next = activateFrozenResource(owner, state, next, current, resource, revisions[resource.previous.scopeId])
  }
  const encoded = JSON.stringify(next)
  parseState(encoded, owner)
  return { plan: { conditions: [{ key: stateKey(owner), value: raw }, ...freezes],
    writes: [{ key: stateKey(owner), value: encoded }] },
  configs: effectivePrivateReplicaConfigs(next).filter(config => config.origin === pending.origin) }
}

/** One transaction publishes cursor, acknowledgment and exact outbox under the current credential revision. */
export async function persistPrivateReplicaState(owner: string, config: IdentityReplicaConfig, expectedGeneration: number,
  incoming: ReplicaState<BlindObject>, ensureIdentity: () => void = () => {}, maintenance?: ReplicaCredentialFreeze) {
  if (config.purpose !== "identity") throw new Error("Workspace progress belongs to WorkspaceEngine")
  const freeze = await replicaCredentialFreezeCondition(owner, config, maintenance)
  const updated = await mutate(owner, state => {
    const selected = matchingConfig(state, config)
    const binding = privateReplicaBinding(owner, selected)
    const next = parseReplicaState<BlindObject>(incoming, binding)
    const previous = selectedReplicaProgress(owner, selected, state.progress[scopeKey(config)])
    if (next.generation !== expectedGeneration + 1) throw new Error("Invalid replica progress generation")
    if (previous.generation !== expectedGeneration || next.cursor < previous.cursor) throw new ReplicaProgressConflictError({
      expectedGeneration, actualGeneration: previous.generation, attemptedCursor: next.cursor, currentCursor: previous.cursor })
    const copy = structuredClone(state)
    copy.progress[scopeKey(config)] = { revision: selected.preferenceRevision!, cursor: next.cursor, lastUploaded: next.lastUploaded, replication: next }
    return copy
  }, ensureIdentity, [freeze])
  return effectiveReplicaConfigs(updated)
}
