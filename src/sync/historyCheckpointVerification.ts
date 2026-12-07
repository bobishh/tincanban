import { free, getChangesMetaSince, getHeads, load, save, stats } from "@automerge/automerge/slim"
import { defaultStorage } from "../storage"
import type { HistoryCheckpointRequest, HistoryCheckpointResult, HistoryPressureRequest, HistoryPressureResult } from "./peerHistoryArchiveWorkerContract"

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

export async function readStoredWorkspaceBytes(workspaceId: string): Promise<Uint8Array | null> {
  const bytes = await defaultStorage.loadCausalBytes(workspaceId)
  return bytes ? bytes.slice() : readStoredAdmittedWorkspaceBytes(workspaceId)
}

export async function readStoredAdmittedWorkspaceBytes(workspaceId: string): Promise<Uint8Array | null> {
  const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
  if (!saved) return null
  try { return save(saved.doc) }
  finally { free(saved.doc) }
}

export async function checkStoredHistoryPressure({ workspaceId, heads, baselineId, operationLimit }:
  HistoryPressureRequest): Promise<HistoryPressureResult> {
  const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
  if (!saved) return "stale"
  const { doc } = saved
  try {
    if (getHeads(doc).sort().join() !== heads.join()) return "stale"
    const operations = stats(doc).numOps
    if (operations < operationLimit) return "below-limit"
    const changes = getChangesMetaSince(doc, [])
    const opCount = (change: { startOp: number; maxOp: number }) => change.maxOp - change.startOp + 1
    // Exclude the largest bulk import or the single recognized compact genesis.
    const roots = baselineId === null ? [] : changes.filter(change => change.deps.length === 0)
    const allowance = baselineId === null ? changes.reduce((largest, change) => Math.max(largest, opCount(change)), 0)
      : roots.length === 1 && roots[0]?.message?.includes('"kind":"workspace-history-basis"') ? opCount(roots[0]) : Infinity
    return operations - allowance >= operationLimit ? "above-limit" : "below-limit"
  } finally { free(doc) }
}
