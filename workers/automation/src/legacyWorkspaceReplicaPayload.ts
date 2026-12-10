import { applyChanges, clone, decodeChange, free, getChangesSince, getHeads, hasHeads, load, save, view } from "@automerge/automerge/slim"
import { decodeBlindBytes, encodeBlindBytes, rustyHash } from "@meta-uber/mesh-replication/rusty-replica"
import { canonicalizeJson } from "../../../src/domain/identityCrypto"
import type { AttachmentLocator } from "../../../src/product-replica/attachmentLocator"

export type WorkspaceReplicaSnapshot<Authorization = unknown, Chat = unknown> = {
  version: 1 | 2 | 4; workspaceId: string; document: string; authorization: Authorization; chat: Chat
  attachments?: AttachmentLocator[]; history?: unknown; historyArchive?: unknown
}
type WorkspaceReplicaDelta = Omit<WorkspaceReplicaSnapshot, "version" | "document" | "history" | "historyArchive"> & {
  version: 3; kind: "document-changes"; heads: string[]; changes: string[]
}
type ArchivedDelta<Chat> = { archived: true; workspaceId: string; chat: Chat; attachments?: AttachmentLocator[] }
type CheckArchive = (hashes: readonly string[]) => Promise<boolean>
const invalidSnapshot = "Encrypted snapshot does not match this workspace"
const maximumReplicaPlaintextBytes = 16 * 1024 * 1024 - 16

function assertFullSnapshotShape(value: Record<string, unknown>) {
  const { history } = value
  const referenced = history && typeof history === "object" && "kind" in history && history.kind === "archive-reference"
  const version = referenced ? 4 : history === undefined ? 1 : 2
  if (value.kind !== undefined || typeof value.document !== "string" || value.changes !== undefined ||
      value.version !== version || (version === 1 && value.historyArchive !== undefined) ||
      (version === 4 && value.historyArchive === undefined)) throw new Error(invalidSnapshot)
}

export type WorkspaceDeltaBase = { heads: string[]; metadataDigest: string }

/** A committed frontier and one digest are sufficient to prepare the next document delta. */
export async function prepareWorkspaceReplicaDelta(next: WorkspaceReplicaSnapshot, previous?: WorkspaceDeltaBase):
  Promise<{ base?: WorkspaceDeltaBase; delta?: Uint8Array }> {
  let document: ReturnType<typeof load> | undefined
  try {
    const metadataDigest = await rustyHash(new TextEncoder().encode(canonicalizeJson(metadata(next))))
    document = load(decodeBlindBytes(next.document))
    const heads = getHeads(document)
    if (!heads.length || heads.length > 256) return {}
    const base = { heads, metadataDigest }
    if (!previous || previous.metadataDigest !== metadataDigest || !hasHeads(document, previous.heads)) return { base }
    const changes = getChangesSince(document, previous.heads)
    if (!changes.length) return { base }
    const payload: WorkspaceReplicaDelta = { version: 3, kind: "document-changes", workspaceId: next.workspaceId,
      authorization: next.authorization, chat: next.chat, heads, changes: changes.map(encodeBlindBytes),
      ...(next.attachments === undefined ? {} : { attachments: next.attachments }) }
    return { base, delta: new TextEncoder().encode(canonicalizeJson(payload)) }
  } catch { return {} }
  finally { if (document) free(document) }
}

/** Decode a current board without admitting it; each host must still verify signed causal authority. */
export function readWorkspaceReplicaSnapshot<Authorization = unknown, Chat = unknown>(plaintext: Uint8Array,
  workspaceId: string, readDocument: () => Promise<Uint8Array>): Promise<WorkspaceReplicaSnapshot<Authorization, Chat>>
export function readWorkspaceReplicaSnapshot<Authorization = unknown, Chat = unknown>(plaintext: Uint8Array,
  workspaceId: string, readDocument: () => Promise<Uint8Array>, checkArchive: CheckArchive):
  Promise<WorkspaceReplicaSnapshot<Authorization, Chat> | ArchivedDelta<Chat>>
export async function readWorkspaceReplicaSnapshot(plaintext: Uint8Array,
  workspaceId: string, readDocument: () => Promise<Uint8Array>, checkArchive?: CheckArchive):
  Promise<WorkspaceReplicaSnapshot | ArchivedDelta<unknown>> {
  const value = decodeWorkspaceReplicaPayload(plaintext, workspaceId)
  if ("document" in value) return value
  const result = mergeWorkspaceReplicaDelta(value, await readDocument())
  if ("document" in result) return result
  if (await checkArchive?.(result.missingHeads)) return archivedWorkspaceReplicaDelta(value)
  throw new Error("Document change dependencies are unavailable")
}

export function decodeWorkspaceReplicaPayload(plaintext: Uint8Array, workspaceId: string): WorkspaceReplicaSnapshot | WorkspaceReplicaDelta {
  const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext))
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error(invalidSnapshot)
  const value = decoded as Record<string, unknown>
  if (value.workspaceId !== workspaceId || !value.authorization || Object.hasOwn(value, "archived")) throw new Error(invalidSnapshot)
  if (value.kind === "document-changes") {
    const delta = value as WorkspaceReplicaDelta
    assertDeltaShape(delta)
    return delta
  }
  assertFullSnapshotShape(value)
  return value as WorkspaceReplicaSnapshot
}

function assertDeltaShape(value: WorkspaceReplicaDelta & { document?: unknown; history?: unknown; historyArchive?: unknown }) {
  if (value.version !== 3 || value.document !== undefined || value.history !== undefined || value.historyArchive !== undefined || !Array.isArray(value.changes) ||
      !value.changes.length || value.changes.some(change => typeof change !== "string") || !Array.isArray(value.heads) ||
      !value.heads.length || value.heads.length > 256 || value.heads.some(head => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head))) throw new Error(invalidSnapshot)
}

function archivedWorkspaceReplicaDelta(value: WorkspaceReplicaDelta): ArchivedDelta<unknown> {
  return { archived: true, workspaceId: value.workspaceId, chat: value.chat,
    ...(value.attachments === undefined ? {} : { attachments: value.attachments }) }
}

function mergeWorkspaceReplicaDelta(value: WorkspaceReplicaDelta, bytes: Uint8Array):
  WorkspaceReplicaSnapshot | { missingHeads: string[] } {
  const changes = value.changes.map(decodeBlindBytes)
  let document = load(bytes)
  try {
    ;[document] = applyChanges(document, changes)
    const hashes = changes.map(change => decodeChange(change).hash)
    const frontier = [...new Set([...hashes, ...value.heads])]
    if (!hasHeads(document, frontier)) return { missingHeads: frontier }
    // Fork only when the local union also contains edits outside the sender's frontier.
    // Forking an already exact frontier duplicates the full CRDT operation history.
    const sameFrontier = canonicalizeJson(getHeads(document).sort()) === canonicalizeJson([...value.heads].sort())
    if (!sameFrontier) {
      const source = clone(view(document, value.heads))
      free(document)
      document = source
    }
    if (!hasHeads(document, hashes)) throw new Error(invalidSnapshot)
    return { version: 1, workspaceId: value.workspaceId, document: encodeBlindBytes(save(document)),
      authorization: value.authorization, chat: value.chat, ...(value.attachments === undefined ? {} : { attachments: value.attachments }) }
  } finally { free(document) }
}

function metadata(snapshot: WorkspaceReplicaSnapshot): unknown {
  const rest = { ...snapshot } as Partial<WorkspaceReplicaSnapshot>
  delete rest.document
  const authorization = snapshot.authorization
  if (!authorization || typeof authorization !== "object" || !("authority" in authorization)) return rest
  const policy = { ...authorization } as Record<string, unknown>
  if (policy.version === 1 && Array.isArray(policy.records)) delete policy.records
  else if (policy.version === 2 && Array.isArray(policy.pages)) delete policy.pages
  return { ...rest, authorization: policy }
}
