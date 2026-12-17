import { load } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../../src/domain/model"
import { readWorkspaceBytesInWorker, readWorkspaceEditorSnapshotInWorker } from "../../src/runtime/workspaceDocumentWorkerClient"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredWorkspaceRevision } from "../../src/storageJournal"

export async function readFixtureWorkspace(workspaceId: string) {
  const saved = await readWorkspaceEditorSnapshotInWorker(workspaceId)
  return saved && { doc: saved.document, heads: saved.heads }
}

/** Snapshot used only to construct or inspect persisted CRDT evidence in a test. */
export async function readNativeFixtureDocument(workspaceId: string) {
  const bytes = await readWorkspaceBytesInWorker(workspaceId)
  if (!bytes) throw new Error("The test workspace has no admitted snapshot")
  return load<WorkspaceDocumentV2>(bytes)
}

export async function staleFixtureWorkspaceAuthority(workspaceId: string) {
  const journal = await openWorkspaceJournal()
  const transaction = journal.transaction("revisions", "readwrite")
  const revisions = transaction.objectStore("revisions")
  const row = await requestResult(revisions.get(workspaceId)) as StoredWorkspaceRevision | undefined
  if (!row?.workspaceEngine) throw new Error("The test workspace has no engine checkpoint")
  const { authorityFingerprint } = row.workspaceEngine
  row.workspaceEngine.authorityFingerprint = "stale-authority"
  row.revision = crypto.randomUUID()
  delete row.editorHeads
  delete row.admissionKey
  revisions.put(row)
  await transactionDone(transaction)
  return { revision: row.revision, authorityFingerprint }
}

export async function readFixtureBaseline(workspaceId: string) {
  const { readWorkspaceEngineCheckpoint } = await import("../../src/storageJournal")
  const { evaluateWorkspaceCheckpointInWorker } = await import("../../src/runtime/workspaceEnginePolicy")
  const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
  if (!checkpoint) throw new Error("The test workspace has no engine checkpoint")
  const { historyBaselineId } = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes,
    { type: "inspectHistoryLineage" })
  return historyBaselineId ?? null
}

export async function fixtureHistoryPressure(workspaceId: string) {
  const { readWorkspaceEngineCheckpoint } = await import("../../src/storageJournal")
  const { evaluateWorkspaceInWorker } = await import("../../src/runtime/workspaceEngineWorkerClient")
  const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
  if (!checkpoint) throw new Error("Missing history checkpoint")
  return JSON.parse(await evaluateWorkspaceInWorker(checkpoint.configuration, "null", checkpoint.bytes,
    JSON.stringify({ type: "inspectHistoryPressure" }), Date.now())).historyPressure
}

/** Submit signed original history through the product policy without publishing it. */
export async function inspectSignedCandidate(workspaceId: string, document: Uint8Array, bundle: {
  authority: import("../../src/product-replica/workspaceAdmission").WorkspaceWriteAuthorityEvidence
  records: unknown[]
}) {
  const { readWorkspaceRevisionRecord } = await import("../../src/storageJournal")
  const { evaluateWorkspaceCheckpointInWorker } = await import("../../src/runtime/workspaceEnginePolicy")
  const row = await readWorkspaceRevisionRecord(workspaceId)
  if (!row?.workspaceEngine) throw new Error("Missing editor checkpoint")
  const { currentOwner, currentEpoch: _, ...controls } = bundle.authority
  const { configuration } = row.workspaceEngine
  const result = await evaluateWorkspaceCheckpointInWorker(configuration, {
    snapshot: { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document: Array.from(document) },
    proofs: bundle.records, baselines: [],
  }, undefined, { type: "recoverEditor" })
  if (!result.editorDocument || !result.editorHeads || !result.recoveryDecisions?.every(item => item.status.type === "admitted")) {
    throw new Error("Signed candidate was not fully admitted")
  }
  return { row, result }
}

export async function installSignedHistory(id: string, bytes: Uint8Array, bundle: Parameters<typeof inspectSignedCandidate>[2]) {
  const { row, result } = await inspectSignedCandidate(id, bytes, bundle)
  const { evaluateWorkspaceCheckpointInWorker, workspaceCheckpointProjection } = await import("../../src/runtime/workspaceEnginePolicy")
  const { persistRuntimeCheckpoint } = await import("../../src/runtime/workspaceCommit")
  const { state } = await evaluateWorkspaceCheckpointInWorker(row.workspaceEngine!.configuration, null, result.checkpoint, { type: "inspect" })
  const commit = await persistRuntimeCheckpoint(await openWorkspaceJournal(), id, row.revision, {
    kind: "advance", bytes: result.checkpoint, projection: workspaceCheckpointProjection({ ...result, state }),
    reviewPending: result.reviewPending, checkWrite() {},
  }, () => {})
  if (!commit.matched) throw new Error("Candidate lost a concurrent edit")
  await (await import("../../src/state")).reconcile()
}


/** Persist a real unsigned change in review while preserving the admitted editor projection. */
export async function quarantineFixtureEdit(id: string, change: (draft: WorkspaceDocumentV2) => void) {
  const { defaultStorage } = await import("../../src/storage")
  const { openWorkspaceJournal, readWorkspaceRevisionRecord } = await import("../../src/storageJournal")
  const { evaluateWorkspaceCheckpointInWorker } = await import("../../src/runtime/workspaceEnginePolicy")
  const { persistRuntimeCheckpoint } = await import("../../src/runtime/workspaceCommit")
  const { exportAuthorizationBundle } = await import("../../src/runtime/changeAuthorization")
  const A = await import("@automerge/automerge/slim")
  const bytes = await readWorkspaceBytesInWorker(id)
  if (!bytes) throw new Error("Missing admitted workspace")
  const { authority, records } = await exportAuthorizationBundle(bytes)
  if (!authority) throw new Error("Workspace fixture authority unavailable")
  const { currentOwner, currentEpoch: _, ...controls } = authority
  const source = A.load<WorkspaceDocumentV2>(bytes)
  const raw = A.change(source, change)
  let document: number[], hash: string
  try { document = Array.from(A.save(raw)); hash = A.getHeads(raw)[0]! }
  finally { A.free(raw) }
  const row = await readWorkspaceRevisionRecord(id)
  if (!row?.workspaceEngine) throw new Error("Missing checkpoint")
  const result = await evaluateWorkspaceCheckpointInWorker(row.workspaceEngine.configuration, {
    snapshot: { ...controls, workspaceId: id, expectedCurrentOwner: currentOwner, document }, proofs: records,
  }, undefined, { type: "recoverEditor" })
  await defaultStorage.withWorkspaceTransaction(id, async transaction => {
    if (transaction.capturedRevision !== row.revision || !result.reviewPending) throw new Error("Missing quarantined evidence")
    const { matched } = await persistRuntimeCheckpoint(await openWorkspaceJournal(), id, row.revision,
      { kind: "advance", bytes: result.checkpoint, reviewPending: result.reviewPending, checkWrite() {} }, () => {})
    if (!matched) throw new Error("Review fixture changed")
  })
  return hash
}
