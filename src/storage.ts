import * as Automerge from "@automerge/automerge/slim"
import type {
  TransactionReceipt,
  WorkspaceDocumentV2,
  PersonalRootDocumentV1,
} from "./domain/model"
import { forgetWorkspaceInRoot } from "./domain/personalRoot"
import { PersonalRootMapStore } from "./storagePersonalRoot"
import { StorageTransactionAccess, type LoadedWorkspaceDocument } from "./storageTransactionAccess"
import {
  persistRuntimeCheckpoint,
  WorkspaceRevisionConflict,
  type WorkspaceCommit,
} from "./runtime/workspaceCommit"
import { includesWorkspaceHeads, partitionCatalog, type WorkspaceMeta } from "./storageCatalog"
import {
  deleteWorkspaceJournal,
  readWorkspaceAdmission,
  readWorkspaceEngineCheckpoint,
  type StoredWorkspaceSnapshot,
  openWorkspaceJournal, listCommittedWorkspaces,
  requestResult,
  transactionDone,
  type StoredReceiptRecord,
} from "./storageJournal"
import { withWorkspaceMutation } from "./workspaceMutation"

export { WorkspaceRevisionConflict } from "./runtime/workspaceCommit"
export { isWorkspaceAuthorityMutation, type WorkspaceTransactionContext, type WorkspaceAuthorityMutationContext } from "./storageTransactionAccess"
export type { WorkspaceTransactionClaim } from "./storageTransactionClaims"
export { claimWorkspaceTransaction, resolveWorkspaceTransactionClaim } from "./storageTransactionClaims"

let testStorageFailureHook = false
type StorageFailureWindow = Window & { __TINCANBAN_INJECT_STORAGE_FAILURE__?: boolean }

export function setStorageFailureHookForTest(active: boolean) {
  testStorageFailureHook = active
  if (typeof window !== "undefined") (window as StorageFailureWindow).__TINCANBAN_INJECT_STORAGE_FAILURE__ = active
}

export function checkStorageFailureHook() {
  if (testStorageFailureHook) {
    throw new Error("Storage failure injected")
  }
  const failureWindow = typeof window === "undefined" ? undefined : window as StorageFailureWindow
  if (failureWindow?.__TINCANBAN_INJECT_STORAGE_FAILURE__) {
    throw new Error("Storage failure injected")
  }
}

const memoryPersonalRoots = new Map<string, PersonalRootDocumentV1>()

export class WorkspaceStorage extends StorageTransactionAccess {
  private personalRootStore: PersonalRootMapStore
  protected checkWorkspaceWrites() { checkStorageFailureHook() }

  constructor(personalRoots = memoryPersonalRoots) {
    super()
    this.personalRootStore = new PersonalRootMapStore(personalRoots, checkStorageFailureHook)
  }

  async listWorkspaces(): Promise<WorkspaceMeta[]> {
    return (await this.listWorkspaceCatalog()).available
  }

  async listArchivedWorkspaces(): Promise<WorkspaceMeta[]> {
    return (await this.listWorkspaceCatalog()).archived
  }

  async listWorkspaceCatalog(): Promise<{ available: WorkspaceMeta[]; archived: WorkspaceMeta[] }> {
    return partitionCatalog(await listCommittedWorkspaces())
  }

  async removeWorkspaceCopy(workspaceId: string): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      const departure = await this.departureState(workspaceId)
      const root = await this.loadPersonalRoot()
      if (!root?.workspaces[workspaceId]) throw new Error("Workspace is missing from the personal catalog")
      await this.updatePersonalRootForIdentity(root.identity.personId, current => {
        if (!current) throw new Error("Personal catalog is unavailable")
        forgetWorkspaceInRoot(current, workspaceId)
        return current
      })
      if (departure !== "pending" && !await this.personalRootStore.hasWorkspaceReference(workspaceId)) await this.purgeWorkspaceData(workspaceId)
    })
  }

  private async departureState(workspaceId: string) {
    const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
    if (!checkpoint) return
    const { evaluateWorkspaceCheckpointInWorker } = await import("./runtime/workspaceEnginePolicy")
    const { departure } = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectDeparture" })
    if (departure === undefined) throw new Error("Workspace departure state is unavailable")
    return departure?.state
  }

  async clearDepartedWorkspaceCopy(workspaceId: string): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      if (!(await this.loadPersonalRoot())?.workspaces[workspaceId]?.forgotten ||
          await this.personalRootStore.hasWorkspaceReference(workspaceId)) return
      if (await this.departureState(workspaceId) === "completed") await this.purgeWorkspaceData(workspaceId)
    })
  }

  async restoreWorkspaceCopy(workspaceId: string): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      const root = await this.loadPersonalRoot()
      if (!root?.workspaces[workspaceId]?.forgotten) return
      await this.updatePersonalRootForIdentity(root.identity.personId, current => {
        if (current?.workspaces[workspaceId]) current.workspaces[workspaceId]!.forgotten = false
        return current
      })
    })
  }

  protected async assertWorkspaceDataWritable(workspaceId: string): Promise<void> {
    if ((await this.loadPersonalRoot())?.workspaces[workspaceId]?.forgotten) {
      throw new Error("Workspace copy was removed from this device")
    }
  }

  async purgeWorkspaceForTest(workspaceId: string): Promise<void> { await this.purgeWorkspaceData(workspaceId) }

  private async purgeWorkspaceData(workspaceId: string): Promise<void> {
    this.invalidateWorkspaceTransactions(workspaceId)
    await deleteWorkspaceJournal(workspaceId)
  }

  /** Publish an editor projection and receipt with their authoritative checkpoint. */
  protected async commitWorkspaceAtRevision(workspaceId: string, commit: WorkspaceCommit,
    expectedRevision: string | null, ensureCurrent: () => void): Promise<boolean> {
    if (typeof window === "undefined") {
      checkStorageFailureHook()
      await this.assertWorkspaceDataWritable(workspaceId)
      const { doc, bytes, checkpoint, receipt } = commit
      if (doc.id !== workspaceId) throw new Error("Workspace commit ID mismatch")
      const { readCommittedWorkspaceProjection } = await import("./storageJournal")
      const previous = await readCommittedWorkspaceProjection(workspaceId)
      if (expectedRevision === null && previous) throw new Error("Workspace already exists")
      await this.assertWorkspaceTransition(previous, doc)
      const heads = Automerge.getHeads(doc).sort()
      ensureCurrent()
      await commit.beforeWrite?.()
      const { matched, updated } = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, expectedRevision,
        { kind: "commit", checkpoint, previous, receipt,
          projection: { bytes, heads, state: doc, archiveRequired: commit.archiveRequired } }, ensureCurrent)
      if (!matched) throw new WorkspaceRevisionConflict()
      return !!updated
    }
    throw new Error("Workspace checkpoint commits require a worker")
  }

  private async assertWorkspaceTransition(previous: StoredWorkspaceSnapshot | undefined, doc: Automerge.Doc<WorkspaceDocumentV2>): Promise<void> {
    if (!previous || doc.archivedAt || previous.archivedAt === null) return
    const stored = previous.archivedAt !== undefined ? previous : await (await import("./runtime/workspaceDocumentWorkerClient"))
      .inspectDocument({ kind: "metadata", bytes: previous.bytes })
    if (stored.archivedAt && !includesWorkspaceHeads(doc, stored.heads)) throw new Error("Workspace was archived in another tab")
  }

  async loadWorkspaceDoc(workspaceId: string): Promise<LoadedWorkspaceDocument | null> {
    const { loadWorkspaceEngineDocument } = await import("./runtime/workspaceEngineCheckpoint")
    return await loadWorkspaceEngineDocument(workspaceId) ?? null
  }

  async readWorkspaceOwner(workspaceId: string): Promise<string | undefined> {
    const basis = await readWorkspaceAdmission(workspaceId)
    if (basis) return basis.ownerPersonId
    if (typeof window !== "undefined") {
      const { readStoredWorkspaceSummary } = await import("./runtime/workspaceDocumentWorkerClient")
      return (await readStoredWorkspaceSummary(workspaceId))?.ownerPersonId
    }
    const loaded = await this.loadWorkspaceDoc(workspaceId)
    if (loaded) {
      try { return loaded.doc.ownerPersonId }
      finally { Automerge.free(loaded.doc) }
    }
  }

  async getReceipt(workspaceId: string, transactionId: string): Promise<TransactionReceipt | null> {
    const transaction = (await openWorkspaceJournal()).transaction("receipts", "readonly")
    const done = transactionDone(transaction)
    const record = await requestResult(transaction.objectStore("receipts").get(`${workspaceId}:${transactionId}`)) as StoredReceiptRecord | undefined
    await done
    return record?.receipt ?? null
  }

  async savePersonalRoot(root: PersonalRootDocumentV1): Promise<void> {
    return this.personalRootStore.save(root)
  }

  async updatePersonalRootForIdentity(
    personId: string,
    update: (current: PersonalRootDocumentV1 | null) => PersonalRootDocumentV1 | null | Promise<PersonalRootDocumentV1 | null>,
  ): Promise<PersonalRootDocumentV1 | null> {
    return this.personalRootStore.update(personId, update)
  }

  async loadPersonalRootForIdentity(personId: string): Promise<PersonalRootDocumentV1 | null> {
    return this.personalRootStore.loadForIdentity(personId)
  }

  async loadPersonalRoot(rootId?: string): Promise<PersonalRootDocumentV1 | null> {
    return this.personalRootStore.load(rootId)
  }
}

export const defaultStorage = new WorkspaceStorage()

/** Worker operations bind the personal catalog to the profile captured by the caller. */
export class WorkspaceIdentityStorage extends WorkspaceStorage {
  constructor(private readonly personId?: string) { super() }

  override loadPersonalRoot(rootId?: string) {
    if (rootId) return super.loadPersonalRoot(rootId)
    if (!this.personId) throw new Error("Identity is unavailable for workspace storage")
    return this.loadPersonalRootForIdentity(this.personId)
  }
}
