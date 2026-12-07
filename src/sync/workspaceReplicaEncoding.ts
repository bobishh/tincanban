import { encodeBlindBytes, rustyHash } from "@meta-uber/mesh-replication/rusty-replica"
import { canonicalizeJson } from "../domain/identityCrypto"
import type { WorkspaceHistorySnapshot } from "../product-replica"
import { maximumReplicaPlaintextBytes, prepareWorkspaceReplicaDelta, type WorkspaceDeltaBase,
  type WorkspaceReplicaSnapshot } from "../product-replica/workspaceReplicaPayload"

const encoder = new TextEncoder()

export type WorkspaceReplicaDraft = Omit<WorkspaceReplicaSnapshot, "document" | "history"> & { history?: WorkspaceHistorySnapshot }

function encodeWithinLimit(snapshot: WorkspaceReplicaSnapshot): Uint8Array | undefined {
  const json = canonicalizeJson(snapshot)
  if (json.length > maximumReplicaPlaintextBytes) return undefined
  const bytes = encoder.encode(json)
  return bytes.length <= maximumReplicaPlaintextBytes ? bytes : undefined
}

function fitWorkspaceReplica(draft: WorkspaceReplicaDraft, bytes: Uint8Array) {
  const snapshot: WorkspaceReplicaSnapshot = { ...draft, document: encodeBlindBytes(bytes) }
  const inline = encodeWithinLimit(snapshot)
  if (inline) return { snapshot, inline }
  const { history } = draft
  if (snapshot.historyArchive !== undefined && history && "proofs" in history) {
    snapshot.version = 4
    snapshot.history = { kind: "archive-reference", signedJson: history.signedJson }
    const referenced = encodeWithinLimit(snapshot)
    if (referenced) return { snapshot, inline: referenced }
  }
  throw new Error("Workspace snapshot exceeds Rusty object limit")
}

export async function encodeWorkspaceReplica(draft: WorkspaceReplicaDraft, bytes: Uint8Array,
  produceDelta: boolean, previous?: WorkspaceDeltaBase) {
  const { snapshot, inline } = fitWorkspaceReplica(draft, bytes)
  const [hash, parts, prepared] = await Promise.all([
    rustyHash(inline), fingerprintWorkspaceReplica(snapshot),
    produceDelta ? prepareWorkspaceReplicaDelta(snapshot, previous) : undefined,
  ])
  const delta = prepared?.delta
  return { hash, parts, base: prepared?.base,
    plaintext: delta && delta.length <= maximumReplicaPlaintextBytes ? delta : inline }
}

export async function fingerprintIncomingReplica(snapshot: WorkspaceReplicaSnapshot) {
  const [hash, parts] = await Promise.all([fingerprintJson(snapshot), fingerprintWorkspaceReplica(snapshot)])
  return { hash, parts }
}

async function fingerprintWorkspaceReplica(snapshot: WorkspaceReplicaSnapshot) {
  if (typeof snapshot.document !== "string") throw new Error("Encrypted snapshot does not match this workspace")
  const { authorization, chat, history, historyArchive, attachments } = snapshot
  const [document, authority, chatHash, files, archive] = await Promise.all([
    rustyHash(encoder.encode(snapshot.document)), fingerprintJson(authorization), fingerprintJson(chat),
    attachments?.length ? fingerprintJson(attachments) : undefined,
    history === undefined ? undefined : fingerprintJson(historyArchive === undefined ? history : [history, historyArchive]),
  ])
  return { document, authority, chat: chatHash, ...(files === undefined ? {} : { attachments: files }),
    ...(archive === undefined ? {} : { history: archive }) }
}

function fingerprintJson(value: unknown) { return rustyHash(encoder.encode(canonicalizeJson(value))) }
