import type * as Automerge from "@automerge/automerge/slim"
import type { Heads, WorkspaceDocumentV2 } from "./domain/model"
import { StorageWorkspaceMetadata } from "./storageWorkspaceMetadata"
import { invalidateWorkspaceAdmissionBasis, updateWorkspaceReviewVisibility, WorkspaceRevisionConflict, type WorkspaceCommit } from "./runtime/workspaceCommit"
import { readWorkspaceRevisionRecord, type StoredCausalEvidence } from "./storageJournal"
import { withWorkspaceMutation } from "./workspaceMutation"
import { isCurrentWorkspaceTransaction, isLiveWorkspaceTransaction, registerWorkspaceTransaction,
  type RegisteredWorkspaceTransaction } from "./storageTransactionClaims"
import type { StoredWorkspaceRevision } from "./storageJournalRecords"

export type LoadedWorkspaceDocument = {
  doc: Automerge.Doc<WorkspaceDocumentV2>
  heads: Heads
  bytes: Uint8Array
}

export interface WorkspaceTransactionContext {
  readonly workspaceId: string
  readonly capturedRevision: string | null
  loadWorkspaceDoc(): Promise<LoadedWorkspaceDocument | null>
  loadCausalEvidence(): Promise<StoredCausalEvidence | null>
  readEngineRevision(): Promise<Pick<StoredWorkspaceRevision, "workspaceEngine" | "editorHeads" | "projectionOwner"> | undefined>
  invalidateAuthorityBasis(): Promise<void>
  setReviewDismissal(changeHash: string, dismissed: boolean): Promise<void>
  commitWorkspace(commit: WorkspaceCommit): Promise<boolean>
}

type WorkspaceTransactionState = RegisteredWorkspaceTransaction & {
  storage: StorageTransactionAccess
}

export interface WorkspaceAuthorityMutationContext {
  readonly workspaceId: string
  readonly capturedRevision: string | null
  write<T>(operation: () => Promise<T>): Promise<T>
}
type WorkspaceAuthorityMutationState = {
  storage: StorageTransactionAccess
  workspaceId: string
  live: boolean
  contextCurrent: () => boolean
  write: <T>(operation: () => Promise<T>) => Promise<T>
  invalidation?: Promise<void>
}
const workspaceAuthorityMutationStates = new WeakMap<object, WorkspaceAuthorityMutationState>()

export function isWorkspaceAuthorityMutation(context: WorkspaceAuthorityMutationContext | undefined,
  workspaceId: string, storage: StorageTransactionAccess): boolean {
  const state = context && workspaceAuthorityMutationStates.get(context as object)
  return !!state && state.live && state.contextCurrent() && state.storage === storage && state.workspaceId === workspaceId
}

export abstract class StorageTransactionAccess extends StorageWorkspaceMetadata {
  protected abstract assertWorkspaceDataWritable(workspaceId: string): Promise<void>
  private readonly workspaceLifecycles = new Map<string, number>()
  abstract loadWorkspaceDoc(workspaceId: string):
    Promise<LoadedWorkspaceDocument | null>

  async withWorkspaceTransaction<T>(workspaceId: string,
    operation: (context: WorkspaceTransactionContext) => Promise<T>): Promise<T> {
    return withWorkspaceMutation(workspaceId, () => this.runWorkspaceTransaction(workspaceId, operation))
  }

  async withWorkspaceAuthorityMutation<T>(workspaceId: string,
    operation: (context: WorkspaceAuthorityMutationContext) => Promise<T>): Promise<T> {
    return this.withWorkspaceTransaction(workspaceId, transaction => this.runAuthorityMutation(workspaceId, transaction, operation))
  }

  invalidateWorkspaceTransactions(workspaceId: string): void {
    this.workspaceLifecycles.set(workspaceId, (this.workspaceLifecycles.get(workspaceId) ?? 0) + 1)
  }

  protected abstract commitWorkspaceAtRevision(workspaceId: string, commit: WorkspaceCommit,
    expectedRevision: string | null, ensureCurrent: () => void): Promise<boolean>

  private async runWorkspaceTransaction<T>(workspaceId: string,
    operation: (context: WorkspaceTransactionContext) => Promise<T>): Promise<T> {
    const state = await this.captureTransactionState(workspaceId)
    const context = this.createTransactionContext(state)
    state.context = context as object
    registerWorkspaceTransaction(context as object, state)
    try {
      return await operation(context)
    } finally {
      state.live = false
    }
  }

  private async captureTransactionState(workspaceId: string): Promise<WorkspaceTransactionState> {
    const revision = (await this.readWorkspaceRevision(workspaceId)) ?? null
    const lifecycle = this.workspaceLifecycles.get(workspaceId) ?? 0
    return {
      storage: this, workspaceId,
      revision,
      lifecycle, live: true, used: false,
      lifecycleCurrent: () => lifecycle === (this.workspaceLifecycles.get(workspaceId) ?? 0),
    }
  }

  private createTransactionContext(state: WorkspaceTransactionState): WorkspaceTransactionContext {
    const assertCurrent = () => this.assertTransactionCurrent(state)
    const assertLive = () => {
      assertCurrent()
      if (state.used) throw new Error("Workspace transaction context is missing, superseded, or already used")
    }
    const context: WorkspaceTransactionContext = {
      workspaceId: state.workspaceId,
      capturedRevision: state.revision,
      loadWorkspaceDoc: () => {
        if (typeof window === "undefined") { assertLive(); return this.loadWorkspaceDoc(state.workspaceId) }
        throw new Error("Native workspace reads require a workspace worker")
      },
      loadCausalEvidence: () => { assertLive(); return this.loadCausalEvidence(state.workspaceId) },
      readEngineRevision: async () => {
        assertLive()
        const row = await readWorkspaceRevisionRecord(state.workspaceId)
        if ((row?.revision ?? null) !== state.revision) throw new WorkspaceRevisionConflict()
        return row
      },
      invalidateAuthorityBasis: async () => {
        assertLive()
        this.checkWorkspaceWrites()
        await invalidateWorkspaceAdmissionBasis(state.workspaceId, state.revision, assertCurrent)
        state.used = true
      },
      setReviewDismissal: async (changeHash, dismissed) => {
        assertLive()
        state.used = true
        await this.assertWorkspaceDataWritable(state.workspaceId)
        await updateWorkspaceReviewVisibility(state.workspaceId, state.revision, changeHash, dismissed, () => {
          assertCurrent()
          this.checkWorkspaceWrites()
        })
      },
      commitWorkspace: commit => {
        assertLive()
        state.used = true
        return this.commitWorkspaceAtRevision(state.workspaceId, commit, state.revision, assertCurrent)
      },
    }
    return Object.freeze(context)
  }

  private async runAuthorityMutation<T>(workspaceId: string, transaction: WorkspaceTransactionContext,
    operation: (context: WorkspaceAuthorityMutationContext) => Promise<T>): Promise<T> {
    if (!isLiveWorkspaceTransaction(transaction as object, workspaceId, this)) throw new WorkspaceRevisionConflict()
    const state: WorkspaceAuthorityMutationState = {
      storage: this, workspaceId, live: true,
      contextCurrent: () => isLiveWorkspaceTransaction(transaction as object, workspaceId, this),
      write: operation => this.writeAuthorityMutation(state, transaction, operation),
    }
    const context = Object.freeze({ workspaceId, capturedRevision: transaction.capturedRevision,
      write: <R>(write: () => Promise<R>) => state.write(write) })
    workspaceAuthorityMutationStates.set(context, state)
    try {
      return await operation(context)
    } finally {
      state.live = false
      workspaceAuthorityMutationStates.delete(context)
    }
  }

  private async writeAuthorityMutation<T>(state: WorkspaceAuthorityMutationState, transaction: WorkspaceTransactionContext,
    operation: () => Promise<T>): Promise<T> {
    if (!state.live || !state.contextCurrent()) throw new WorkspaceRevisionConflict()
    if (!state.invalidation) state.invalidation = transaction.invalidateAuthorityBasis()
    await state.invalidation
    if (!state.live || !state.contextCurrent()) throw new WorkspaceRevisionConflict()
    return operation()
  }

  private assertTransactionCurrent(state: WorkspaceTransactionState): void {
    if (!isCurrentWorkspaceTransaction(state.context, state, this)) throw new WorkspaceRevisionConflict()
  }
}
