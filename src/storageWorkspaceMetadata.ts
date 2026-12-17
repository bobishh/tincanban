import { openWorkspaceJournal, workspaceRevisionKey,
  requestResult, transactionDone, type StoredWorkspaceSnapshot, type StoredCausalEvidence } from "./storageJournal"
import { storedReviewMetadata,
  type StoredWorkspaceRevision } from "./storageJournalRecords"

export abstract class StorageWorkspaceMetadata {
  protected abstract checkWorkspaceWrites(): void
  async readWorkspaceRevision(workspaceId: string): Promise<string | undefined> {
    const tx = (await openWorkspaceJournal()).transaction("revisions")
    const done = transactionDone(tx)
    const key = await workspaceRevisionKey(tx, workspaceId, "workspaceRevision")
    await done
    return key?.[1]
  }

  /** Read revision and admitted editor heads in one metadata-only IndexedDB transaction. */
  async readAdmittedEditorState(workspaceId: string): Promise<{ revision?: string; current: boolean; heads?: string[] }> {
    const tx = (await openWorkspaceJournal()).transaction("revisions")
    const done = transactionDone(tx)
    const projected = await workspaceRevisionKey(tx, workspaceId, "editorProjection")
    const revision = projected?.[3] ?? (await workspaceRevisionKey(tx, workspaceId, "workspaceRevision"))?.[1]
    await done
    return { revision, current: Boolean(projected), heads: projected?.[2] }
  }

  async matchesEditorProjection(workspaceId: string, expectedRevision: string | undefined, expectedHeads?: readonly string[]): Promise<boolean> {
    const state = await this.readAdmittedEditorState(workspaceId)
    if (state.current && state.revision === expectedRevision) return true
    if (!state.current || !state.heads || !expectedHeads) return false
    return state.heads.join() === [...expectedHeads].sort().join()
  }

  async loadCausalEvidence(workspaceId: string): Promise<(StoredCausalEvidence & { admittedBytes: Uint8Array }) | null> {
    if (typeof window !== "undefined") throw new Error("Workspace review evidence requires a worker")
    const { readWorkspaceEngineReviewEvidence } = await import("./runtime/workspaceEngineCheckpoint")
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(["revisions", "snapshots"], "readonly")
    const done = transactionDone(transaction)
    const [revision, snapshot] = await Promise.all([
      requestResult(transaction.objectStore("revisions").get(workspaceId)) as Promise<StoredWorkspaceRevision | undefined>,
      requestResult(transaction.objectStore("snapshots").get(workspaceId)) as Promise<StoredWorkspaceSnapshot | undefined>,
    ])
    await done
    if (revision?.recoveryPending) throw new Error("Workspace recovery is pending")
    if (!revision?.workspaceEngine) return null
    const evidence = readWorkspaceEngineReviewEvidence(revision.workspaceEngine)
    return { ...evidence, ...storedReviewMetadata(snapshot) }
  }

}
