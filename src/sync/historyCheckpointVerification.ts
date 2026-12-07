import { free, getChangesMetaSince, getHeads, load } from "@automerge/automerge/slim"
import { defaultStorage } from "../storage"
import type { HistoryCheckpointRequest, HistoryCheckpointResult } from "./peerHistoryArchiveWorkerContract"

export async function checkStoredHistoryCheckpoint({ workspaceId, ownerPersonId, checkStoredOwner, bytes }:
  HistoryCheckpointRequest): Promise<HistoryCheckpointResult> {
  const evidence = await defaultStorage.loadCausalEvidence(workspaceId)
  if (!evidence?.decisions.length || evidence.decisions.some(decision => decision.status.type !== "admitted")) return "incomplete"
  if (checkStoredOwner) {
    const admitted = await defaultStorage.loadWorkspaceDoc(workspaceId)
    if (!admitted) return "mismatch"
    try { if (admitted.doc.ownerPersonId !== ownerPersonId) return "mismatch" }
    finally { free(admitted.doc) }
  }

  const raw = load<{ id: string; ownerPersonId: string }>(evidence.bytes)
  let snapshot: ReturnType<typeof load> | undefined
  try {
    if (raw.id !== workspaceId || raw.ownerPersonId !== ownerPersonId) return "mismatch"
    const admitted = new Set(evidence.decisions.map(decision => decision.hash))
    const history = getChangesMetaSince(raw, [])
    if (history.length !== admitted.size || !history.every(change => admitted.has(change.hash))) return "mismatch"
    if (!bytes) return "covered"
    snapshot = load(bytes)
    return getHeads(snapshot).sort().join() === getHeads(raw).sort().join() ? "covered" : "mismatch"
  } finally { free(raw); if (snapshot) free(snapshot) }
}
