import * as Automerge from "@automerge/automerge/slim"
import * as crdtHistory from "./crdtHistory"
import type {
  TransactionReceipt,
  ChangeProof,
  WorkspaceDocumentV2,
  PersonalRootDocumentV1,
  Heads,
} from "./domain/model"
import { records } from "./sync/workspaceChangeProofStore"
import { mergeAuthorizationRecords, type WorkspaceChangeAuthorization } from "./product-replica/workspaceAuthorizationRecords"
import { canonicalizeJson } from "./domain/identity"
import { causalEvidenceChanged, snapshotCausalEvidence, replayAdmittedJournal } from "./causalEvidence"
import type { StoredProofsV1 } from "./domain/proofs"
import { fromBase64Url } from "./domain/identity"
import { listPendingWorkspaceDepartures, readPendingWorkspaceDeparture, updatePendingWorkspaceDeparture, completeWorkspaceDeparture } from "./storageWorkspaceDeparture"
import { forgetWorkspaceInRoot } from "./domain/personalRoot"
import { PersonalRootMapStore } from "./storagePersonalRoot"
import { StorageTransactionAccess, type LoadedWorkspaceDocument } from "./storageTransactionAccess"
import {
  persistWorkspaceInIndexedDb,
  persistWorkspaceLocally,
  WorkspaceRevisionConflict,
  type WorkspaceRevisionBasis,
  type WorkspaceCommitCommand,
} from "./storageCommitSupport"
import { includesWorkspaceHeads, partitionCatalog, readWorkspaceCatalogRecords, type WorkspaceMeta } from "./storageCatalog"
import {
  deleteWorkspaceJournal,
  readWorkspaceSnapshot,
  type StoredWorkspaceSnapshot,
  openWorkspaceJournal,
  requestResult,
  transactionDone,
  readLocalJournal,
  recordsForWorkspace,
  type StoredChange,
  type StoredProofRecord,
  type StoredReceiptRecord,
  type StoredCausalEvidence,
  type StoredWorkspaceRevision,
  type WorkspaceEngineCheckpoint,
} from "./storageJournal"
import { withWorkspaceMutation } from "./workspaceMutation"
import { traceStorageRead, type StorageReadTrace } from "./storageReadTrace"
import { createDeltaWorkspaceDocument } from "./workspaceDeltaJournal"

export type { StoredChange } from "./storageJournal"
export { WorkspaceRevisionConflict } from "./storageCommitSupport"
export type { WorkspaceTransactionContext, WorkspaceAuthorityMutationContext } from "./storageTransactionAccess"
export type { WorkspaceTransactionClaim } from "./storageTransactionClaims"
export { isWorkspaceAuthorityMutation } from "./storageTransactionAccess"
export { claimWorkspaceTransaction, resolveWorkspaceTransactionClaim } from "./storageTransactionClaims"

function canReuseDocument(doc: Automerge.Doc<WorkspaceDocumentV2> | undefined, workspaceId: string, heads: Heads) {
  return doc?.id === workspaceId && Automerge.getHeads(doc).sort().join() === heads.slice().sort().join()
}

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
  private loadedDocuments = new Map<string, Automerge.Doc<WorkspaceDocumentV2>>()
  protected checkDeltaWrites() { checkStorageFailureHook() }
  protected withHistoryProgressMutation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    return withWorkspaceMutation(workspaceId, operation)
  }

  constructor(personalRoots = memoryPersonalRoots) {
    super()
    this.personalRootStore = new PersonalRootMapStore(personalRoots, checkStorageFailureHook)
  }

  /** Capture a storage-owned workspace basis and keep it live through admission and commit. */
  private rememberDocument(workspaceId: string, doc?: Automerge.Doc<WorkspaceDocumentV2>) {
    const previous = this.loadedDocuments.get(workspaceId)
    this.loadedDocuments.delete(workspaceId)
    if (previous) Automerge.free(previous)
    if (doc) this.loadedDocuments.set(workspaceId, Automerge.clone(doc))
    if (this.loadedDocuments.size > 8) {
      const oldest = this.loadedDocuments.keys().next().value!
      Automerge.free(this.loadedDocuments.get(oldest)!)
      this.loadedDocuments.delete(oldest)
    }
  }

  /** A recovery transaction replaces durable sources outside the ordinary command cache. */
  invalidateWorkspaceCache(workspaceId: string): void {
    this.advanceWorkspaceLifecycle(workspaceId)
    this.delta.forget(workspaceId)
    this.rememberDocument(workspaceId)
    this.forgetReceivedHistory(workspaceId)
  }

  private decodeSnapshot(snapshot: StoredWorkspaceSnapshot, reusable?: Automerge.Doc<WorkspaceDocumentV2>) {
    // Recheck durable heads on every read so other tabs cannot leave a stale cache.
    const cached = canReuseDocument(reusable, snapshot.workspaceId, snapshot.heads)
      ? reusable : this.loadedDocuments.get(snapshot.workspaceId)
    return canReuseDocument(cached, snapshot.workspaceId, snapshot.heads)
      ? Automerge.clone(cached!) : Automerge.load<WorkspaceDocumentV2>(snapshot.bytes)
  }

  async listWorkspaces(): Promise<WorkspaceMeta[]> {
    return (await this.listWorkspaceCatalog()).available
  }

  async listArchivedWorkspaces(): Promise<WorkspaceMeta[]> {
    return (await this.listWorkspaceCatalog()).archived
  }

  async listWorkspaceCatalog(): Promise<{ available: WorkspaceMeta[]; archived: WorkspaceMeta[] }> {
    return partitionCatalog(await readWorkspaceCatalogRecords())
  }

  async removeWorkspaceCopy(workspaceId: string): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      const root = await this.loadPersonalRoot()
      if (!root?.workspaces[workspaceId]) throw new Error("Workspace is missing from the personal catalog")
      if (await readPendingWorkspaceDeparture(workspaceId, root.identity.personId)) {
        await updatePendingWorkspaceDeparture(workspaceId, root.identity.personId, { removeCopy: true })
      }
      await this.updatePersonalRootForIdentity(root.identity.personId, current => {
        if (!current) throw new Error("Personal catalog is unavailable")
        forgetWorkspaceInRoot(current, workspaceId)
        return current
      })
      if (!(await listPendingWorkspaceDepartures()).some(entry => entry.workspaceId === workspaceId) &&
        !await this.personalRootStore.hasWorkspaceReference(workspaceId)) await this.purgeWorkspaceData(workspaceId)
    })
  }

  async completeWorkspaceDepartureDelivery(workspaceId: string, personId: string): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      const pending = await readPendingWorkspaceDeparture(workspaceId, personId)
      if (!pending?.delivered) throw new Error("Workspace delivery is not confirmed")
      const others = (await listPendingWorkspaceDepartures()).some(entry => entry.workspaceId === workspaceId && entry.personId !== personId)
      if (pending.removeCopy && !others && !await this.personalRootStore.hasWorkspaceReference(workspaceId)) await this.purgeWorkspaceData(workspaceId)
      await completeWorkspaceDeparture(workspaceId, personId)
    })
  }

  async restoreWorkspaceCopy(workspaceId: string, accessEpoch?: number): Promise<void> {
    await withWorkspaceMutation(workspaceId, async () => {
      const root = await this.loadPersonalRoot()
      const pending = root && await readPendingWorkspaceDeparture(workspaceId, root.identity.personId)
      if (pending) {
        const resumed = accessEpoch !== undefined && accessEpoch > pending.departure.record.payload.accessEpoch
        await updatePendingWorkspaceDeparture(workspaceId, root.identity.personId, { removeCopy: false, resumed })
      }
      if (!root?.workspaces[workspaceId]?.forgotten) return
      await this.updatePersonalRootForIdentity(root.identity.personId, current => {
        if (current?.workspaces[workspaceId]) current.workspaces[workspaceId]!.forgotten = false
        return current
      })
    })
  }

  protected async assertWorkspaceDataWritable(workspaceId: string): Promise<void> {
    if ((await this.loadPersonalRoot())?.workspaces[workspaceId]?.forgotten && !(await listPendingWorkspaceDepartures()).some(entry => entry.workspaceId === workspaceId)) {
      throw new Error("Workspace copy was removed from this device")
    }
  }

  async purgeWorkspaceForTest(workspaceId: string): Promise<void> { await this.purgeWorkspaceData(workspaceId) }

  private async purgeWorkspaceData(workspaceId: string): Promise<void> {
    this.advanceWorkspaceLifecycle(workspaceId)
    this.delta.forget(workspaceId)
    this.rememberDocument(workspaceId)
    await deleteWorkspaceJournal(workspaceId)
  }

  /** Snapshot, authorization evidence and optional local transaction are one durable unit. */
  protected async commitWorkspaceAtRevision(
    workspaceId: string,
    doc: Automerge.Doc<WorkspaceDocumentV2>,
    bytes: Uint8Array,
    authorizations: WorkspaceChangeAuthorization[],
    command: WorkspaceCommitCommand | undefined,
    causalEvidence: StoredCausalEvidence | undefined,
    onPhase: ((phase: string) => void) | undefined,
    expectedBasis: WorkspaceRevisionBasis,
    compactChangeHashes: string[] = [],
    ensureContextCurrent: () => void,
    beforeWrite?: () => Promise<void>,
    workspaceEngine?: WorkspaceEngineCheckpoint,
  ): Promise<{ proofChanged: boolean; causalChanged: boolean }> {
    checkStorageFailureHook()
    await this.assertWorkspaceDataWritable(workspaceId)
    const prepared = await this.prepareWorkspaceCommit(workspaceId, doc, bytes, authorizations, command,
      causalEvidence, onPhase, expectedBasis, ensureContextCurrent)
    if (beforeWrite) await beforeWrite()
    if (!workspaceEngine && this.workspaceCommitUnchanged(prepared.committed, prepared.snapshot,
      prepared.savedCommand ? undefined : command, compactChangeHashes, prepared.causalChanged,
      prepared.checkpointChanged, prepared.incomingProofChanged)) {
      this.rememberDocument(workspaceId, doc)
      return { proofChanged: false, causalChanged: false }
    }
    const proofChanged = await this.persistWorkspaceState(workspaceId, prepared.snapshot, prepared.committed,
      prepared.previousProofs, authorizations, command, prepared.causalChanged, prepared.checkpointChanged,
      prepared.activeTailChanges, prepared.activeTailBytes, expectedBasis, compactChangeHashes,
      ensureContextCurrent, onPhase, workspaceEngine)
    // Memory projections advance only after the durable transaction completes.
    this.delta.forget(workspaceId)
    this.rememberDocument(workspaceId, doc)
    onPhase?.("completed")
    return { proofChanged, causalChanged: prepared.causalChanged }
  }

  private async prepareWorkspaceCommit(
    workspaceId: string, doc: Automerge.Doc<WorkspaceDocumentV2>, bytes: Uint8Array,
    authorizations: WorkspaceChangeAuthorization[], command: WorkspaceCommitCommand | undefined,
    causalEvidence: StoredCausalEvidence | undefined, onPhase: ((phase: string) => void) | undefined,
    expectedBasis: WorkspaceRevisionBasis, ensureContextCurrent: () => void,
  ) {
    if (doc.id !== workspaceId) throw new Error("Workspace commit ID mismatch")
    onPhase?.("snapshot-read")
    const committed = await this.readWorkspaceCommitBasis(workspaceId, expectedBasis)
    await this.assertWorkspaceTransition(committed, doc)
    const snapshot = this.createCommitSnapshot(workspaceId, doc, bytes, causalEvidence, committed)
    const { activeTailChanges, activeTailBytes } = await this.measureHistoryTail(committed, doc, snapshot)
    // Reread authorizations before the transaction so standalone proof updates are preserved.
    onPhase?.("proof-read")
    const previousProofs = await records(workspaceId)
    const causalChanged = causalEvidenceChanged(committed?.causalEvidence, snapshot.causalEvidence)
    const checkpointChanged = canonicalizeJson(committed?.causalEvidence?.admissionCheckpoint) !==
      canonicalizeJson(snapshot.causalEvidence?.admissionCheckpoint)
    const incomingProofChanged = canonicalizeJson(previousProofs) !==
      canonicalizeJson(mergeAuthorizationRecords(previousProofs, authorizations))
    const savedCommand = command ? await this.getReceipt(workspaceId, command.receipt.transactionId) : null
    if (command && savedCommand && savedCommand.changeHash !== command.receipt.changeHash) {
      throw new Error("Transaction ID conflicts with a committed change")
    }
    ensureContextCurrent()
    return { committed, snapshot, activeTailChanges, activeTailBytes, previousProofs,
      causalChanged, checkpointChanged, incomingProofChanged, savedCommand }
  }

  private async measureHistoryTail(previous: StoredWorkspaceSnapshot | undefined, doc: Automerge.Doc<WorkspaceDocumentV2>,
    snapshot: StoredWorkspaceSnapshot) {
    if (!previous || previous.heads.join() === snapshot.heads.join()) return { activeTailChanges: 0, activeTailBytes: 0 }
    if (typeof window === "undefined") return crdtHistory.activeHistoryDifference(previous.heads, doc, snapshot.heads)
    const { inspectDocument } = await import("./sync/workspaceDocumentWorkerClient")
    return inspectDocument({ kind: "history-difference", bytes: snapshot.bytes, workspaceId: snapshot.workspaceId,
      heads: snapshot.heads, previousHeads: previous.heads })
  }

  private createCommitSnapshot(
    workspaceId: string, doc: Automerge.Doc<WorkspaceDocumentV2>, bytes: Uint8Array,
    causalEvidence: StoredCausalEvidence | undefined, previous: StoredWorkspaceSnapshot | undefined,
  ): StoredWorkspaceSnapshot {
    return {
      id: workspaceId, workspaceId, title: doc.title, archivedAt: doc.archivedAt ?? null, ownerPersonId: doc.ownerPersonId,
      heads: Automerge.getHeads(doc).sort(), bytes: new Uint8Array(bytes), savedAt: new Date().toISOString(),
      causalEvidence: snapshotCausalEvidence(causalEvidence, previous?.causalEvidence),
      receivedHistory: previous?.receivedHistory ? structuredClone(previous.receivedHistory) : undefined,
    }
  }

  private async readWorkspaceCommitBasis(workspaceId: string, expected: WorkspaceRevisionBasis): Promise<StoredWorkspaceSnapshot | undefined> {
    const [revision, frontier, snapshot] = await Promise.all([
      this.readWorkspaceRevision(workspaceId), this.readDeltaFrontier(workspaceId), readWorkspaceSnapshot(workspaceId),
    ])
    const changed = (revision ?? null) !== expected.revision ||
      canonicalizeJson(frontier ?? null) !== canonicalizeJson(expected.frontier) ||
      (snapshot?.receivedHistory?.baselineId ?? null) !== expected.baselineId
    if (changed) throw new WorkspaceRevisionConflict()
    return snapshot
  }

  private async assertWorkspaceTransition(previous: StoredWorkspaceSnapshot | undefined, doc: Automerge.Doc<WorkspaceDocumentV2>): Promise<void> {
    if (!previous || doc.archivedAt || previous.archivedAt === null) return
    const { inspectDocument } = await import("./sync/workspaceDocumentWorkerClient")
    const stored = await inspectDocument({ kind: "metadata", bytes: previous.bytes })
    if (stored.archivedAt && !includesWorkspaceHeads(doc, stored.heads)) throw new Error("Workspace was archived in another tab")
  }

  private workspaceCommitUnchanged(committed: StoredWorkspaceSnapshot | undefined, snapshot: StoredWorkspaceSnapshot,
    command: WorkspaceCommitCommand | undefined, compactHashes: string[], causalChanged: boolean,
    checkpointChanged: boolean, incomingProofChanged: boolean): committed is StoredWorkspaceSnapshot {
    return Boolean(committed && !command && compactHashes.length === 0 && !causalChanged && !checkpointChanged &&
      !incomingProofChanged && committed.heads.join() === snapshot.heads.join())
  }

  private persistWorkspaceState(workspaceId: string, snapshot: StoredWorkspaceSnapshot,
    previous: StoredWorkspaceSnapshot | undefined, previousProofs: WorkspaceChangeAuthorization[],
    authorizations: WorkspaceChangeAuthorization[], command: WorkspaceCommitCommand | undefined,
    causalChanged: boolean, checkpointChanged: boolean, activeTailChanges: number, activeTailBytes: number,
    expectedBasis: WorkspaceRevisionBasis, compactChangeHashes: string[],
    ensureContextCurrent: () => void, onPhase?: (phase: string) => void,
    workspaceEngine?: WorkspaceEngineCheckpoint): Promise<boolean> {
    if (typeof indexedDB === "undefined") return persistWorkspaceLocally(workspaceId, snapshot, previous, previousProofs,
      authorizations, command, activeTailChanges, activeTailBytes, expectedBasis, compactChangeHashes, ensureContextCurrent)
    return persistWorkspaceInIndexedDb(workspaceId, snapshot, previous, previousProofs, authorizations, command,
      causalChanged, checkpointChanged, activeTailChanges, activeTailBytes, expectedBasis, compactChangeHashes,
      ensureContextCurrent, (transaction, id) => this.clearDeltaRows(transaction, id), onPhase, workspaceEngine)
  }

  async loadWorkspaceDoc(
    workspaceId: string, reusable?: Automerge.Doc<WorkspaceDocumentV2>, trace?: StorageReadTrace,
  ): Promise<LoadedWorkspaceDocument | null> {
    if (typeof window === "undefined") {
      const engine = await this.loadWorkspaceEngineDocument(workspaceId)
      if (engine) return engine
      const warm = await traceStorageRead(trace, "warm-document", () => this.loadWarmAdmittedDocument(workspaceId))
      return warm ?? this.loadColdNativeDocument(workspaceId, reusable, trace)
    }
    throw new Error("Native workspace reads require a workspace worker")
  }

  private async loadWorkspaceEngineDocument(workspaceId: string): Promise<LoadedWorkspaceDocument | undefined> {
    if (typeof window === "undefined") {
      if (typeof indexedDB === "undefined") return
      const transaction = (await openWorkspaceJournal()).transaction(["revisions", "snapshots"])
      const done = transactionDone(transaction)
      const stored = await requestResult(transaction.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision | undefined
      // Only a writer that commits the admitted snapshot with the engine marks this revision.
      const snapshot = stored?.workspaceEngine && stored.editorRevision === stored.revision
        ? await requestResult(transaction.objectStore("snapshots").get(workspaceId)) as StoredWorkspaceSnapshot | undefined
        : undefined
      await done
      if (!stored?.workspaceEngine) return
      if (snapshot) {
        let doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
        try { doc = Automerge.load<WorkspaceDocumentV2>(snapshot.bytes) }
        catch { /* Recover an unreadable projection from the checkpoint. */ }
        if (doc && canReuseDocument(doc, workspaceId, snapshot.heads)) return { doc, heads: [...snapshot.heads].sort() }
        if (doc) Automerge.free(doc)
      }
      const { readWorkspaceEngineDocument } = await import("./sync/workspaceEngineCheckpoint")
      const doc = Automerge.load<WorkspaceDocumentV2>(readWorkspaceEngineDocument(stored.workspaceEngine))
      const heads = Automerge.getHeads(doc).sort()
      if (doc.id !== workspaceId) {
        Automerge.free(doc)
        if (!heads.length) return
        throw new Error("Workspace engine document does not match the stored workspace")
      }
      return { doc, heads }
    }
    throw new Error("Workspace journal reads require a worker")
  }

  private async loadColdNativeDocument(workspaceId: string, reusable?: Automerge.Doc<WorkspaceDocumentV2>, trace?: StorageReadTrace) {
    if (typeof window === "undefined") {
      const admitted = await traceStorageRead(trace, "admitted-snapshot", () => this.loadAdmittedDocument(workspaceId, reusable))
      if (admitted) return admitted
      await traceStorageRead(trace, "received-history", () => this.ensureReceivedHistory(workspaceId, trace))
      const incremental = await traceStorageRead(trace, "delta-document", () => this.delta.loadDocument(workspaceId, reusable))
      if (incremental && !incremental.frontier.invalidated) {
        const { doc, heads, ...verifiedDelta } = incremental
        return { doc, heads, verifiedDelta, receivedHistoryBaselineId: verifiedDelta.basis.receivedHistory?.baselineId } satisfies LoadedWorkspaceDocument
      }
      return this.loadJournalProjection(workspaceId, reusable, trace, incremental)
    }
    throw new Error("Cold workspace restoration requires a worker")
  }

  private async loadJournalProjection(workspaceId: string, reusable?: Automerge.Doc<WorkspaceDocumentV2>, trace?: StorageReadTrace,
    incremental?: { doc: Automerge.Doc<WorkspaceDocumentV2>; basis: StoredWorkspaceSnapshot }): Promise<LoadedWorkspaceDocument | null> {
    // The verified delta chain already opened the saved projection. Additional
    // legacy journal rows still need to be considered when admission was reset.
    const snapshot = incremental?.basis ?? await traceStorageRead(trace, "snapshot-read", () => readWorkspaceSnapshot(workspaceId))
    let doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
    try {
      doc = incremental?.doc
      const changes = await traceStorageRead(trace, "journal-read", () => this.listChanges(workspaceId))
      if (!snapshot && changes.length === 0) return null
      const projection = doc ?? await traceStorageRead(trace, "automerge-load", () => snapshot
        ? this.decodeSnapshot(snapshot, reusable) : Automerge.init<WorkspaceDocumentV2>(), { bytes: snapshot?.bytes.byteLength ?? 0 })
      doc = projection
      doc = await traceStorageRead(trace, "journal-replay", () => replayAdmittedJournal(projection, changes,
        snapshot?.causalEvidence, snapshot?.receivedHistory?.excludedLocalChangeHashes),
      { changeCount: changes.length, bytes: changes.reduce((total, change) => total + change.bytes.byteLength, 0) })
      const heads = Automerge.getHeads(doc).sort()
      this.rememberDocument(workspaceId, doc)
      return { doc, heads, receivedHistoryBaselineId: snapshot?.receivedHistory?.baselineId }
    } catch (error) {
      if (doc) try { Automerge.free(doc) } catch { /* Preserve the read error if the native instance already failed. */ }
      throw error
    }
  }

  private async loadWarmAdmittedDocument(workspaceId: string):
    Promise<LoadedWorkspaceDocument | undefined> {
    const warm = await this.delta.loadWarmDocument(workspaceId)
    if (warm) {
      this.rememberDocument(workspaceId)
      const { doc, heads, ...verifiedDelta } = warm
      const { frontier } = verifiedDelta
      try {
        const saved = typeof indexedDB === "undefined" ? undefined : await this.readRevisionRecord(workspaceId)
        const admission = saved?.startupAdmission
        const startupAdmission = admission && admission.basisHash === frontier.basisHash &&
          Array.isArray(admission.heads) && admission.heads.join() === heads.join()
          ? { ...admission, revision: saved!.revision } : undefined
        return { doc, heads, startupAdmission, verifiedDelta }
      } catch (error) {
        Automerge.free(doc)
        throw error
      }
    }
  }

  private async loadAdmittedDocument(workspaceId: string, reusable?: Automerge.Doc<WorkspaceDocumentV2>):
    Promise<LoadedWorkspaceDocument | undefined> {
    const admitted = await (await this.delta.journal()).readAdmittedProjection(workspaceId)
    if (!admitted) return
    const { basis, delta, startupAdmission } = admitted
    const cached = reusable ?? this.loadedDocuments.get(workspaceId)
    const doc = canReuseDocument(cached, workspaceId, startupAdmission.heads) ? Automerge.clone(cached!) :
      delta ? createDeltaWorkspaceDocument(delta) : Automerge.load<WorkspaceDocumentV2>(basis.bytes)
    if (!canReuseDocument(doc, workspaceId, startupAdmission.heads)) { Automerge.free(doc); return }
    // The verified delta repository owns the decoded document for this frontier.
    if (delta) {
      this.delta.remember(delta, doc)
      this.rememberDocument(workspaceId)
    } else this.rememberDocument(workspaceId, doc)
    return { doc, heads: startupAdmission.heads, startupAdmission, verifiedDelta: delta }
  }

  async readWorkspaceOwner(workspaceId: string): Promise<string | undefined> {
    const saved = typeof indexedDB === "undefined" ? undefined : await this.readRevisionRecord(workspaceId)
    if (typeof saved?.projectionOwner === "string" && saved.projectionOwner) return saved.projectionOwner
    if (typeof window !== "undefined") {
      const { readStoredWorkspaceOwner } = await import("./sync/workspaceDocumentWorkerClient")
      return readStoredWorkspaceOwner(workspaceId)
    }
    const loaded = await this.loadWorkspaceDoc(workspaceId)
    if (loaded) {
      try {
        const owner = loaded.doc.ownerPersonId
        if (owner && saved?.revision) await this.rememberRevisionProjection(workspaceId, saved.revision,
          { projectionOwner: owner }).catch(() => undefined)
        return owner
      } finally { Automerge.free(loaded.doc) }
    }
  }

  async compactWorkspace(
    workspaceId: string,
    doc: Automerge.Doc<WorkspaceDocumentV2>
  ): Promise<void> {
    if (typeof window === "undefined") {
      checkStorageFailureHook()
      const includedHashes = Automerge.getChangesMetaSince(doc, []).map(change => change.hash)
      return this.withWorkspaceTransaction(workspaceId, async context => {
        const current = await context.loadWorkspaceDoc()
        if (!current) throw new Error("Workspace not found")
        try {
          if (current.heads.join() !== Automerge.getHeads(doc).sort().join()) throw new WorkspaceRevisionConflict()
          await context.commitWorkspace(current.doc, Automerge.save(current.doc), [], undefined, undefined, undefined, includedHashes)
        } finally { Automerge.free(current.doc) }
      })
    }
    throw new Error("Native workspace compaction requires a worker")
  }

  async listChanges(workspaceId: string): Promise<StoredChange[]> {
    if (typeof indexedDB !== "undefined") {
      const database = await openWorkspaceJournal()
      const records = await recordsForWorkspace<StoredChange & { id: string }>(database, "changes", workspaceId)
      return records.map(record => ({
        workspaceId: record.workspaceId,
        changeHash: record.changeHash,
        bytes: new Uint8Array(record.bytes),
        addedAt: record.addedAt,
      }))
    }
    return readLocalJournal(workspaceId).changes.map(item => ({
      workspaceId: item.workspaceId,
      changeHash: item.changeHash,
      bytes: fromBase64Url(item.bytesBase64),
      addedAt: item.addedAt,
    }))
  }

  async getReceipt(workspaceId: string, transactionId: string): Promise<TransactionReceipt | null> {
    const key = `${workspaceId}:${transactionId}`
    return typeof indexedDB === "undefined"
      ? readLocalJournal(workspaceId).receipts[transactionId] ?? null
      : (await this.readJournalRecord<StoredReceiptRecord>("receipts", key))?.receipt ?? null
  }

  async getProof(workspaceId: string, changeHash: string): Promise<ChangeProof | null> {
    const key = `${workspaceId}:${changeHash}`
    return typeof indexedDB === "undefined"
      ? readLocalJournal(workspaceId).proofs[changeHash] ?? null
      : (await this.readJournalRecord<StoredProofRecord>("proofs", key))?.proof ?? null
  }

  async getProofs(workspaceId: string): Promise<StoredProofsV1> {
    let records: StoredProofRecord[]
    if (typeof indexedDB !== "undefined") {
      const database = await openWorkspaceJournal()
      records = await recordsForWorkspace<StoredProofRecord>(database, "proofs", workspaceId)
    } else {
      records = Object.entries(readLocalJournal(workspaceId).proofs).map(([changeHash, proof]) => ({
        id: `${workspaceId}:${changeHash}`, workspaceId, changeHash, proof,
      }))
    }
    return {
      grants: [],
      certificates: [],
      actorBindings: [],
      changeProofs: records.map(record => record.proof),
    }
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
