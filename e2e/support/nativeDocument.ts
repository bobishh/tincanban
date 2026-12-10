import { free, load, save } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../../src/domain/model"
import type { LocalProfile } from "../../src/domain/identity"
import { readWorkspaceBytesInWorker, readWorkspaceEditorSnapshotInWorker } from "../../src/sync/workspaceDocumentWorkerClient"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredWorkspaceRevision } from "../../src/storageJournal"

export async function readFixtureWorkspace(workspaceId: string) {
  const saved = await readWorkspaceEditorSnapshotInWorker(workspaceId)
  return saved && { doc: saved.document, heads: saved.heads }
}

/** Snapshot used only to construct or inspect persisted CRDT evidence in a test. */
export async function readNativeFixtureDocument(workspaceId: string) {
  const bytes = await readWorkspaceBytesInWorker(workspaceId, "admitted")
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
  revisions.put(row)
  await transactionDone(transaction)
  return { revision: row.revision, authorityFingerprint }
}

export async function saveLegacyFixtureSnapshot(workspaceId: string, profile: LocalProfile) {
  const { defaultStorage } = await import("../../src/storage")
  const { exportDocumentAuthorizationBundle, recoverStoredWorkspaceAdmission } = await import("../../src/sync/changeAuthorization")
  const doc = await readNativeFixtureDocument(workspaceId)
  try {
    const bundle = await exportDocumentAuthorizationBundle(doc, profile)
    const verified = await recoverStoredWorkspaceAdmission(workspaceId, save(doc), bundle, [])
    await defaultStorage.withWorkspaceTransaction(workspaceId, transaction => transaction.commitWorkspace(doc,
      verified.authorizedDocument, verified.verifiedAuthorizations, undefined, { bytes: verified.rawBytes,
        decisions: verified.decisions, authorizationEvidence: verified.authorizationEvidence, admissionCheckpoint: verified.admissionCheckpoint }))
  } finally { free(doc) }
}
