import type { StoredReceivedHistoryBaseline, StoredWorkspaceSnapshot } from "../storageJournal"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"

function retainedBasis(journal: WorkspaceRecoveryJournal, workspaceId: string, baselineId: string): StoredReceivedHistoryBaseline | undefined {
  const matches = journal.receivedBaselines.filter(row => row.value && typeof row.value === "object" &&
    (row.value as StoredReceivedHistoryBaseline).baselineId === baselineId)
  if (matches.length > 1) throw new Error("Recovery history basis has ambiguous duplicate evidence")
  const row = matches[0], stored = row?.value as StoredReceivedHistoryBaseline | undefined
  if (!stored) return undefined
  if (stored.id !== row!.id || stored.workspaceId !== workspaceId || !["active", "staged", "restored"].includes(stored.state) ||
      !(stored.signedJson instanceof Uint8Array) || stored.signedJson.length > 256 * 1024 || !(stored.document instanceof Uint8Array) ||
      (stored.scopeId === undefined ? !stored.peerProofs || stored.wire !== undefined :
        !stored.pinnedStorage || typeof stored.pinnedStorage !== "object" || Array.isArray(stored.pinnedStorage))) {
    throw new Error("Recovery compact baseline metadata is malformed")
  }
  return stored
}

export function recoverySnapshotHistoryBasis(journal: WorkspaceRecoveryJournal, snapshot: StoredWorkspaceSnapshot): StoredReceivedHistoryBaseline | undefined {
  if (!snapshot.receivedHistory) return undefined
  const baselineId = snapshot.receivedHistory.baselineId
  if (!/^[A-Za-z0-9_-]{43}$/.test(baselineId)) throw new Error("Recovery active basis pointer is malformed")
  const stored = retainedBasis(journal, snapshot.workspaceId, baselineId)
  if (!stored || stored.state !== "active") throw new Error("Recovery snapshot has no matching active history basis")
  return stored
}

/** Select evidence by signed parent ID. WorkspaceEngine verifies the whole recovered lineage. */
export function recoveryHistoryAncestors(journal: WorkspaceRecoveryJournal, active: StoredReceivedHistoryBaseline) {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const ancestors: StoredReceivedHistoryBaseline[] = []
  const visited = new Set([active.baselineId])
  let current = active
  for (let depth = 0; depth < 256; depth++) {
    const { payload } = JSON.parse(decoder.decode(current.signedJson)) as { payload: { previousBaselineId?: unknown } }
    const parent = payload.previousBaselineId
    if (parent == null) return ancestors
    if (typeof parent !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(parent) || visited.has(parent)) {
      throw new Error("Recovery history lineage is malformed")
    }
    const stored = retainedBasis(journal, active.workspaceId, parent)
    if (!stored) return ancestors
    ancestors.push(stored)
    visited.add(parent)
    current = stored
  }
  throw new Error("Recovery history lineage exceeds its bound")
}
