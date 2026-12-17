import type { Doc } from "@automerge/automerge/slim"
import type { WorkspaceCheckpointProjection } from "@meta-uber/mesh-workspace"
import type { TransactionReceipt, WorkspaceDocumentV2 } from "../domain/model"
import { canonicalAuthorityJson, workspaceAdmissionKey } from "./authorityFingerprint"
import type { WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"
import {
  openWorkspaceJournal,
  requestResult, storedReviewMetadata, transactionDone,
  type StoredReceiptRecord,
  type StoredWorkspaceRevision, type StoredWorkspaceSnapshot, type WorkspaceAdmissionIndexKey, type WorkspaceEngineCheckpoint,
} from "../storageJournal"

export class WorkspaceRevisionConflict extends Error {
  readonly code = "workspace_revision_conflict"
  constructor() {
    super("Workspace changed during admission. Reload and retry.")
    this.name = "WorkspaceRevisionConflict"
  }
}

export type WorkspaceCommit = {
  doc: Doc<WorkspaceDocumentV2>
  bytes: Uint8Array
  checkpoint: WorkspaceEngineCheckpoint
  archiveRequired?: boolean
  receipt?: TransactionReceipt
  beforeWrite?: () => Promise<void>
}

type WorkspaceSnapshotState = Pick<WorkspaceDocumentV2, "id" | "title" | "archivedAt" | "ownerPersonId">

function workspaceSnapshotState(workspace: string, value: unknown): WorkspaceSnapshotState | undefined {
  const state = value as Partial<WorkspaceSnapshotState> | null
  if (state?.id === workspace && typeof state.title === "string" && typeof state.ownerPersonId === "string") {
    return { id: workspace, title: state.title, ownerPersonId: state.ownerPersonId, archivedAt: state.archivedAt ?? null }
  }
}

function workspaceSnapshot(doc: WorkspaceSnapshotState, projection: Pick<StoredWorkspaceSnapshot, "heads" | "bytes" | "archiveRequired">,
  previous: StoredWorkspaceSnapshot | undefined, receivedHistory = previous?.receivedHistory): StoredWorkspaceSnapshot {
  return {
    id: doc.id, workspaceId: doc.id, title: doc.title, archivedAt: doc.archivedAt ?? null, ownerPersonId: doc.ownerPersonId,
    ...projection, receivedHistory, review: storedReviewMetadata(previous), savedAt: new Date().toISOString(),
  }
}

export async function updateWorkspaceReviewVisibility(workspace: string, revision: string | null, changeHash: string,
  dismissed: boolean, checkWrite: () => void) {
  if (typeof window !== "undefined") throw new Error("Workspace review writes require a worker")
  const { readWorkspaceEngineReviewEvidence } = await import("./workspaceEngineCheckpoint")
  const result = await writeWorkspaceCheckpoint(await openWorkspaceJournal(), workspace, revision, ["snapshots"], async (tx, current) => {
    const checkpoint = current?.workspaceEngine
    if (!checkpoint || !readWorkspaceEngineReviewEvidence(checkpoint).decisions.some(item => item.hash === changeHash && item.status.type !== "admitted")) {
      throw new Error("Workspace change history is unavailable")
    }
    const snapshots = tx.objectStore("snapshots")
    const snapshot = await requestResult(snapshots.get(workspace) as IDBRequest<StoredWorkspaceSnapshot | undefined>)
    if (!snapshot) throw new Error("Workspace content is unavailable")
    const hidden = new Set(storedReviewMetadata(snapshot)?.dismissedHashes)
    if (hidden.has(changeHash) === dismissed) return
    if (dismissed) hidden.add(changeHash)
    else hidden.delete(changeHash)
    checkWrite()
    snapshots.put({ ...snapshot, review: { dismissedHashes: [...hidden].sort() } })
    return {}
  })
  if (!result.matched) throw new WorkspaceRevisionConflict()
}

export async function invalidateWorkspaceAdmissionBasis(workspace: string, expectedRevision: string | null, ensureCurrent: () => void) {
  const result = await writeWorkspaceCheckpoint(await openWorkspaceJournal(), workspace, expectedRevision,
    [], (_transaction, current) => {
      ensureCurrent()
      // The next open reclassifies the saved projection against current authority.
      if (current) return { editorHeads: undefined }
    })
  if (!result.matched) throw new WorkspaceRevisionConflict()
}

type LocalCheckpointCommit = Pick<WorkspaceCommit, "checkpoint" | "receipt"> & {
  kind: "commit"
  projection: WorkspaceCheckpointProjection
  previous: StoredWorkspaceSnapshot | undefined
}
type RuntimeCheckpointUpdate =
  | { kind: "recover"; recoveryId: string; checkpoint: WorkspaceEngineCheckpoint; projection: WorkspaceCheckpointProjection }
  | { kind: "advance"; bytes: string; configuration?: string; authorityFingerprint?: string; invitationId?: string;
      projection?: WorkspaceCheckpointProjection; historyTransitionId?: string; reviewPending?: boolean;
      checkWrite(): void }
  | { kind: "initialize"; checkpoint: WorkspaceEngineCheckpoint }
  | LocalCheckpointCommit

export async function persistRuntimeCheckpoint(database: IDBDatabase, workspace: string, revision: string | number | null,
  update: RuntimeCheckpointUpdate, assertActive: () => void) {
  if (update.kind === "recover") return publishRecoveryCheckpoint(database, workspace, revision, update, assertActive)
  const stores = update.kind === "initialize" || update.projection ? ["snapshots"] : []
  if (update.kind === "commit") stores.push("receipts")
  return writeWorkspaceCheckpoint(database, workspace, revision, stores, async (transaction, current) => {
    assertActive()
    if (update.kind === "initialize") {
      if (!current?.workspaceEngine) return initializeCheckpoint(transaction, workspace, update.checkpoint, assertActive)
      return
    }
    return publishCheckpoint(transaction, workspace, current, update, assertActive)
  })
}

async function publishRecoveryCheckpoint(database: IDBDatabase, workspace: string, revision: string | number | null,
  update: Extract<RuntimeCheckpointUpdate, { kind: "recover" }>, assertActive: () => void) {
  const transaction = database.transaction(["revisions", "snapshots"], "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  try {
    const revisions = transaction.objectStore("revisions"), snapshots = transaction.objectStore("snapshots")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    const previous = await requestResult(snapshots.get(workspace)) as StoredWorkspaceSnapshot | undefined
    assertActive()
    if (current?.recoveryPending && current.authorityIntent) throw new Error("Workspace authority update is pending")
    const doc = workspaceSnapshotState(workspace, update.projection.state)
    if (!update.recoveryId || !doc) throw new Error("Workspace recovery projection is invalid")
    if (current?.recoveryId === update.recoveryId) {
      if (!matchesRecoveryRetry(current, previous, update, doc)) throw new WorkspaceRevisionConflict()
      await done
      return { matched: true, updated: current }
    }
    if ((current?.revision ?? null) !== revision) { await done; return { matched: false } }
    const snapshot = workspaceSnapshot(doc, { heads: [...update.projection.heads].sort(), bytes: update.projection.bytes, archiveRequired: update.projection.archiveRequired }, undefined,
      update.projection.historyBaselineId ? { baselineId: update.projection.historyBaselineId, excludedLocalChangeHashes: [] } : undefined)
    const updated: StoredWorkspaceRevision = { ...current, id: workspace, workspaceId: workspace, revision: crypto.randomUUID(),
      recoveryId: update.recoveryId, recoveryPending: true, authorityIntent: undefined, workspaceEngine: update.checkpoint,
      projectionOwner: undefined, editorHeads: undefined, admissionKey: undefined }
    snapshots.put(snapshot); revisions.put(updated)
    await done
    return { matched: true, updated }
  } catch (error) {
    try { transaction.abort() } catch { /* The transaction has already completed. */ }
    await done.catch(() => undefined)
    throw error
  }
}

function matchesRecoveryRetry(current: StoredWorkspaceRevision, previous: StoredWorkspaceSnapshot | undefined,
  update: Extract<RuntimeCheckpointUpdate, { kind: "recover" }>, doc: WorkspaceSnapshotState) {
  return !!previous && !checkpointChanged(current.workspaceEngine, update.checkpoint) && matchesProjection(previous, update.projection) &&
    previous.ownerPersonId === doc.ownerPersonId && previous.title === doc.title && previous.archivedAt === doc.archivedAt
}

/** Publish the indexed projection only after the verified authority projection is durable. */
export async function completeRecoveryProjection(database: IDBDatabase, workspace: string, revision: string,
  recoveryId: string, fingerprint: string, assertActive: () => void): Promise<void> {
  const transaction = database.transaction(["revisions", "snapshots"], "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  try {
    const revisions = transaction.objectStore("revisions")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    const snapshot = await requestResult(transaction.objectStore("snapshots").get(workspace)) as StoredWorkspaceSnapshot | undefined
    assertActive()
    if (!current || current.revision !== revision || current.recoveryId !== recoveryId || current.recoveryPending && current.authorityIntent ||
        current.workspaceEngine?.authorityFingerprint !== fingerprint || !snapshot || !snapshot.ownerPersonId) {
      throw new WorkspaceRevisionConflict()
    }
    if (current.recoveryPending) revisions.put({ ...current, recoveryPending: false, projectionOwner: snapshot.ownerPersonId,
      editorHeads: snapshot.heads, admissionKey: checkpointAdmissionKey(current.workspaceEngine, current) })
    await done
  } catch (error) {
    try { transaction.abort() } catch { /* The transaction has already completed. */ }
    await done.catch(() => undefined)
    throw error
  }
}

/** Persist signed authority intent and admitted state together, with reads fenced until projection is verified. */
export async function commitWorkspaceAuthority(database: IDBDatabase, workspace: string, revision: string,
  intent: NonNullable<StoredWorkspaceRevision["authorityIntent"]>, checkpoint: WorkspaceEngineCheckpoint,
  projection: WorkspaceCheckpointProjection, assertActive: () => void, checkWrite: () => void) {
  const transaction = database.transaction(["revisions", "snapshots"], "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  try {
    const revisions = transaction.objectStore("revisions"), snapshots = transaction.objectStore("snapshots")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    const previous = await requestResult(snapshots.get(workspace)) as StoredWorkspaceSnapshot | undefined
    assertActive()
    const doc = workspaceSnapshotState(workspace, projection.state)
    if (!intent.id || !intent.personId || !doc || !previous) throw new Error("Workspace authority intent is invalid")
    if (current?.authorityIntent?.id === intent.id) {
      if (!matchesAuthorityRetry(current, intent, checkpoint, previous, projection)) throw new WorkspaceRevisionConflict()
      await done
      return { matched: true, updated: current }
    }
    if (current?.recoveryPending) throw new Error("Workspace recovery is pending")
    if (current?.revision !== revision) { await done; return { matched: false } }
    checkWrite()
    const snapshot = workspaceSnapshot(doc, { heads: [...projection.heads].sort(), bytes: projection.bytes, archiveRequired: projection.archiveRequired }, previous)
    const updated: StoredWorkspaceRevision = { ...current, revision: crypto.randomUUID(), authorityIntent: structuredClone(intent),
      recoveryPending: true, workspaceEngine: checkpoint, projectionOwner: undefined, editorHeads: undefined, admissionKey: undefined }
    snapshots.put(snapshot); revisions.put(updated)
    await done
    return { matched: true, updated }
  } catch (error) {
    try { transaction.abort() } catch { /* Already completed. */ }
    await done.catch(() => undefined)
    throw error
  }
}

function matchesAuthorityRetry(current: StoredWorkspaceRevision, intent: NonNullable<StoredWorkspaceRevision["authorityIntent"]>,
  checkpoint: WorkspaceEngineCheckpoint, snapshot: StoredWorkspaceSnapshot, projection: WorkspaceCheckpointProjection) {
  return canonicalAuthorityJson(current.authorityIntent) === canonicalAuthorityJson(intent) &&
    !checkpointChanged(current.workspaceEngine, checkpoint) && matchesProjection(snapshot, projection)
}

function matchesProjection(snapshot: StoredWorkspaceSnapshot, projection: WorkspaceCheckpointProjection): boolean {
  return snapshot.heads.join() === [...projection.heads].sort().join() && snapshot.bytes.length === projection.bytes.length &&
    snapshot.bytes.every((byte, index) => byte === projection.bytes[index])
}

export async function completeWorkspaceAuthorityProjection(database: IDBDatabase, workspace: string, revision: string,
  intentId: string, fingerprint: string, assertActive: () => void): Promise<void> {
  const transaction = database.transaction(["revisions", "snapshots"], "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  try {
    const revisions = transaction.objectStore("revisions")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    const snapshot = await requestResult(transaction.objectStore("snapshots").get(workspace)) as StoredWorkspaceSnapshot | undefined
    assertActive()
    if (!current || current.revision !== revision || current.authorityIntent?.id !== intentId ||
        current.workspaceEngine?.authorityFingerprint !== fingerprint || !snapshot?.ownerPersonId) throw new WorkspaceRevisionConflict()
    if (current.recoveryPending) revisions.put(current.authorityIntent.access === "retired"
      ? { ...current, recoveryPending: false, projectionOwner: undefined, editorHeads: undefined, admissionKey: undefined }
      : { ...current, recoveryPending: false, projectionOwner: snapshot.ownerPersonId,
        editorHeads: snapshot.heads, admissionKey: checkpointAdmissionKey(current.workspaceEngine, current) })
    await done
  } catch (error) {
    try { transaction.abort() } catch { /* Already completed. */ }
    await done.catch(() => undefined)
    throw error
  }
}

async function initializeCheckpoint(transaction: IDBTransaction, workspace: string, checkpoint: WorkspaceEngineCheckpoint,
  assertActive: () => void) {
  if (await requestResult(transaction.objectStore("snapshots").getKey(workspace))) {
    throw new Error("Workspace recovery requires a fresh local replica")
  }
  assertActive()
  return { workspaceEngine: checkpoint }
}

async function publishCheckpoint(transaction: IDBTransaction, workspace: string, current: StoredWorkspaceRevision | undefined,
  update: Exclude<RuntimeCheckpointUpdate, { kind: "initialize" | "recover" }>, assertActive: () => void): Promise<CheckpointFields | undefined> {
  const workspaceEngine = checkpointForUpdate(workspace, current, update)
  if (!workspaceEngine) return
  if (!update.projection) return { workspaceEngine }
  const doc = workspaceSnapshotState(workspace, update.projection.state)
  if (!doc) {
    if (update.kind === "commit" || update.historyTransitionId !== undefined) throw new Error("WorkspaceEngine did not provide the admitted projection")
    return { workspaceEngine, editorHeads: undefined }
  }
  const previous = update.kind === "commit" ? update.previous
    : await requestResult(transaction.objectStore("snapshots").get(workspace)) as StoredWorkspaceSnapshot | undefined
  assertActive()
  const snapshot = projectEngineSnapshot(doc, current, update.projection, previous)
  if (update.kind === "commit") {
    const changed = checkpointChanged(current?.workspaceEngine, workspaceEngine) || !!snapshot
    if (!await publishLocalRecords(transaction, workspace, update, changed, assertActive)) return
  }
  return { workspaceEngine, snapshot }
}

function checkpointForUpdate(workspace: string, current: StoredWorkspaceRevision | undefined,
  update: Exclude<RuntimeCheckpointUpdate, { kind: "initialize" | "recover" }>) {
  if (update.kind === "commit") return update.checkpoint
  return advanceCheckpoint(current?.workspaceEngine, update, !current?.editorHeads &&
    !!workspaceSnapshotState(workspace, update.projection?.state))
}

function advanceCheckpoint(checkpoint: WorkspaceEngineCheckpoint | undefined, update: Extract<RuntimeCheckpointUpdate, { kind: "advance" }>, restoreProjection: boolean) {
  if (!checkpoint) throw new WorkspaceRevisionConflict()
  const next = {
    ...checkpoint,
    bytes: update.bytes, configuration: update.configuration ?? checkpoint.configuration,
    authorityFingerprint: update.authorityFingerprint ?? checkpoint.authorityFingerprint,
    invitationId: update.invitationId ?? checkpoint.invitationId,
    reviewPending: update.reviewPending ?? (checkpoint.bytes === update.bytes ? checkpoint.reviewPending : undefined),
  }
  if (!checkpointChanged(checkpoint, next) && !restoreProjection) return
  update.checkWrite()
  return next
}

async function publishLocalRecords(transaction: IDBTransaction, workspace: string, update: LocalCheckpointCommit,
  changed: boolean, assertActive: () => void) {
  const { receipt } = update
  const savedReceipt = receipt ? await publishReceipt(transaction, workspace, receipt, assertActive) : false
  return changed || savedReceipt
}

async function publishReceipt(transaction: IDBTransaction, workspaceId: string, receipt: TransactionReceipt, assertActive: () => void) {
  const receipts = transaction.objectStore("receipts")
  const { transactionId, changeHash } = receipt
  const id = `${workspaceId}:${transactionId}`
  const previous = await requestResult(receipts.get(id)) as StoredReceiptRecord | undefined
  assertActive()
  if (previous) {
    if (previous.receipt.changeHash !== changeHash) throw new Error("Transaction ID conflicts with a committed change")
    return false
  }
  receipts.put({ id, workspaceId, transactionId, receipt })
  return true
}

type CheckpointFields = Pick<StoredWorkspaceRevision, "workspaceEngine" | "editorHeads" | "projectionOwner" | "recoveryId"> & { snapshot?: StoredWorkspaceSnapshot }

/** Publish admitted state and its journal records together while the captured revision is current. */
async function writeWorkspaceCheckpoint(database: IDBDatabase, workspace: string, expectedRevision: string | number | null,
  stores: string[], update: (transaction: IDBTransaction, current: StoredWorkspaceRevision | undefined) =>
    CheckpointFields | undefined | Promise<CheckpointFields | undefined>):
  Promise<{ matched: boolean; updated?: StoredWorkspaceRevision }> {
  const transaction = database.transaction(["revisions", ...stores], "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  try {
    const revisions = transaction.objectStore("revisions")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    if (current?.recoveryPending) throw new Error("Workspace recovery is pending")
    const matched = (current?.revision ?? null) === expectedRevision
    const fields = matched ? await update(transaction, current) : undefined
    let updated: StoredWorkspaceRevision | undefined
    if (fields) {
      const { snapshot, ...checkpoint } = fields
      updated = { ...current, ...checkpoint, id: workspace, workspaceId: workspace, revision: crypto.randomUUID() }
      if (snapshot) {
        transaction.objectStore("snapshots").put(snapshot)
        updated.projectionOwner = snapshot.ownerPersonId
        updated.editorHeads = snapshot.heads
      }
      if (updated.workspaceEngine) updated.admissionKey = checkpointAdmissionKey(updated.workspaceEngine, current)
      revisions.put(updated)
    }
    await done
    return { matched, updated }
  } catch (error) {
    try { transaction.abort() } catch { /* The transaction has already completed. */ }
    await done.catch(() => undefined)
    throw error
  }
}

function checkpointAdmissionKey(engine: WorkspaceEngineCheckpoint, current: StoredWorkspaceRevision | undefined): WorkspaceAdmissionIndexKey {
  const previous = current?.admissionKey
  const authorityKey = previous && current?.workspaceEngine?.configuration === engine.configuration &&
    current.workspaceEngine.authorityFingerprint === engine.authorityFingerprint
    ? (Array.isArray(previous) ? previous[0] : previous)
    : workspaceAdmissionKey(JSON.parse(engine.configuration) as WorkspaceEngineConfiguration, engine.authorityFingerprint)
  return engine.reviewPending === false ? [authorityKey, "empty"] : authorityKey
}

function projectEngineSnapshot(doc: WorkspaceSnapshotState, current: StoredWorkspaceRevision | undefined,
  projection: WorkspaceCheckpointProjection, previous: StoredWorkspaceSnapshot | undefined) {
  const baselineId = projection.historyBaselineId
  const newBaseline = baselineId !== undefined && baselineId !== previous?.receivedHistory?.baselineId
  const heads = [...projection.heads].sort()
  const key = heads.join()
  if (!newBaseline && current?.editorHeads?.join() === key && current.projectionOwner === doc.ownerPersonId &&
    previous?.heads.join() === key && previous.ownerPersonId === doc.ownerPersonId) return
  return workspaceSnapshot(doc, { heads, bytes: projection.bytes, archiveRequired: projection.archiveRequired }, previous,
    baselineId ? { baselineId, excludedLocalChangeHashes: [] } : previous?.receivedHistory)
}

function checkpointChanged(previous: WorkspaceEngineCheckpoint | undefined, next: WorkspaceEngineCheckpoint) {
  return previous?.bytes !== next.bytes || previous.configuration !== next.configuration ||
    previous.authorityFingerprint !== next.authorityFingerprint
}
