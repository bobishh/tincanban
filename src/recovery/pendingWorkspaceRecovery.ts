import { openWorkspaceJournal, requestResult, transactionDone, workspaceRevisionKey, type StoredWorkspaceRevision } from "../storageJournal"

// Both recovery and authority commits clear editorHeads until activation. A
// projected revision therefore needs no checkpoint read to rule out recovery.
export async function readUnprojectedRevision(workspaceId: string) {
  const tx = (await openWorkspaceJournal()).transaction("revisions")
  const done = transactionDone(tx)
  const projection = await workspaceRevisionKey(tx, workspaceId, "editorProjection")
  const revision = projection ? undefined
    : await requestResult(tx.objectStore("revisions").get(workspaceId) as IDBRequest<StoredWorkspaceRevision | undefined>)
  await done
  return revision
}

/** Fail closed while the current SDK recovery activation is unfinished. */
export async function assertNoPendingWorkspaceRecovery(_personId: string, workspaceId: string, recoveryId?: string): Promise<void> {
  const revision = await readUnprojectedRevision(workspaceId)
  assertRecoveryComplete(revision, recoveryId)
}

export function assertRecoveryComplete(revision?: StoredWorkspaceRevision, recoveryId?: string) {
  if (revision?.recoveryPending && (revision.authorityIntent || !recoveryId || revision.recoveryId !== recoveryId)) {
    throw new Error("Workspace recovery is pending. Complete recovery before opening this board.")
  }
}
