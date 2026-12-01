import { free, getHeads, getMissingDeps, hasHeads, load } from "@automerge/automerge/slim"
import { readArchiveIndex, type ArchiveObjectStore, type ArchiveIndexRoot, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { defaultStorage } from "../storage"
import { readPeerHistoryRecoveryObject } from "./workspacePeerHistoryRecoveryObjects"

export type HistoryCatalogue = { context: ArchiveTreeContext; root: ArchiveIndexRoot }
type Checkpoint = { workspaceId: string; baselineId: string; genesisHash: string; sourceHeads: string[]; archive: HistoryCatalogue }

/** The signed catalogue commits to each archived change hash and its dependencies. */
export async function archiveContainsHead(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  const key = `change/${hash}`
  const { entries } = await readArchiveIndex(catalogue.context, catalogue.root, {
    read, async write() { throw new Error("Archive proofs are read only") },
  }, { prefix: key, limit: 1 })
  return entries.some(entry => entry.key === key)
}

/** A storage cursor can still contain snapshots of changes already in the current local archive. */
export async function isArchivedStorageSnapshot(workspaceId: string, personId: string, bytes: Uint8Array, guard: () => void): Promise<boolean> {
  if (!await defaultStorage.readWorkspaceBaselineId(workspaceId)) return false
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(workspaceId, guard)
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const basis = cached ?? await reverifyActiveHistoryForWorkspace(workspaceId, personId, guard)
  if (!basis) throw new Error("Local board checkpoint changed during storage sync")
  try {
    const { payload } = basis.envelope() as { payload: Checkpoint }
    if (payload.workspaceId !== workspaceId) throw new Error("Local checkpoint belongs to another workspace")
    const heads = archivedHeads(bytes, payload)
    if (!heads) return false
    const signedHeads = new Set(payload.sourceHeads)
    const retained = basis.plaintextObjects() as Map<string, Uint8Array>
    for (const hash of heads) {
      if (signedHeads.has(hash)) continue
      await verifyArchivedHead(payload, personId, hash, retained, guard)
    }
    guard()
    return true
  } finally { if (!cached) basis.free() }
}

function archivedHeads(bytes: Uint8Array, payload: Checkpoint): string[] | undefined {
  const snapshot = load(bytes)
  try {
    if (hasHeads(snapshot, [payload.genesisHash])) return undefined
    const heads = getHeads(snapshot)
    if (!heads.length || heads.length > 256 || getMissingDeps(snapshot, heads).length) {
      throw new Error("Storage snapshot does not contain a complete archived frontier")
    }
    return heads
  } finally { free(snapshot) }
}

async function verifyArchivedHead(payload: Checkpoint, personId: string, hash: string, retained: Map<string, Uint8Array>, guard: () => void) {
  guard()
  const covered = await archiveContainsHead(payload.archive, hash,
    async id => retained.get(id) ?? readPeerHistoryRecoveryObject(personId, payload.workspaceId, payload.baselineId, id, guard))
  if (!covered) throw new Error("Storage contains an edit outside this board's archived history")
}
