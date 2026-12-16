import type * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import type { WorkspaceChangeAuthorization } from "./sync/workspaceChangeProofStore"
import { StorageDeltaRepository } from "./storageDeltaRepository"
import type { StoredWorkspaceDelta, WorkspaceDeltaFrontier } from "./workspaceDeltaJournal"
import { openWorkspaceJournal, readWorkspaceSnapshot, readWorkspaceBasisSnapshot, readLocalJournalReference, updateLocalJournal,
  requestResult, transactionDone, type StoredWorkspaceSnapshot, type StoredCausalEvidence, type StoredChange, type StoredHistoryProgress } from "./storageJournal"
import { cloneCausalEvidence, journalNeedsRawEvidence } from "./causalEvidence"
import { canonicalizeJson, sha256Base64Url } from "./domain/identityCrypto"
import { advanceWorkspaceRevision, HISTORY_ACTIVE_BYTE_LIMIT, HISTORY_ACTIVE_CHANGE_LIMIT,
  type StoredWorkspaceRevision, type WorkspaceEngineCheckpoint, type WorkspaceStartupAdmission } from "./storageJournalRecords"

function validBaselineId(value: unknown) { return value === null || typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) }
function validProgressTransition(value: StoredHistoryProgress) {
  if (value.transitionId === undefined) return value.transitionPreviousBaselineId === undefined
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.transitionId) &&
    validBaselineId(value.transitionPreviousBaselineId)
}
function validHistoryProgress(value: StoredHistoryProgress | undefined, workspaceId: string): value is StoredHistoryProgress {
  return !!value && value.id === workspaceId && value.workspaceId === workspaceId && validBaselineId(value.baselineId) &&
    Number.isSafeInteger(value.admittedChanges) && value.admittedChanges >= 0 && value.admittedChanges <= HISTORY_ACTIVE_CHANGE_LIMIT &&
    Number.isSafeInteger(value.encodedBytes) && value.encodedBytes >= 0 && value.encodedBytes <= HISTORY_ACTIVE_BYTE_LIMIT &&
    validProgressTransition(value)
}

async function localHistoryProgress(workspaceId: string): Promise<StoredHistoryProgress> {
  const journal = readLocalJournalReference(workspaceId)
  if (validHistoryProgress(journal.historyProgress, workspaceId)) return structuredClone(journal.historyProgress)
  const snapshot = await readWorkspaceBasisSnapshot(workspaceId)
  const baselineId = snapshot?.receivedHistory?.baselineId ?? null
  const admittedChanges = baselineId ? HISTORY_ACTIVE_CHANGE_LIMIT : Math.min(HISTORY_ACTIVE_CHANGE_LIMIT, journal.changes.length)
  const encodedBytes = baselineId ? HISTORY_ACTIVE_BYTE_LIMIT : Math.min(HISTORY_ACTIVE_BYTE_LIMIT,
    journal.changes.reduce((total, change) => Math.min(HISTORY_ACTIVE_BYTE_LIMIT, total + Math.floor(change.bytesBase64.length * 3 / 4)), 0))
  const row: StoredHistoryProgress = { id: workspaceId, workspaceId, baselineId, admittedChanges, encodedBytes }
  updateLocalJournal(workspaceId, current => ({ ...current, historyProgress: row, revision: crypto.randomUUID() }))
  return structuredClone(row)
}

export abstract class StorageDeltaAccess {
  protected abstract checkDeltaWrites(): void
  protected abstract withHistoryProgressMutation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T>
  abstract listChanges(workspaceId: string): Promise<StoredChange[]>
  protected delta = new StorageDeltaRepository()

  async readDeltaFrontier(workspaceId: string) { return this.delta.frontier(workspaceId) }
  async readDeltaWorkspace(workspaceId: string) { return this.delta.read(workspaceId) }
  async readWorkspaceRevision(workspaceId: string): Promise<string | undefined> {
    if (typeof indexedDB === "undefined") return readLocalJournalReference(workspaceId).revision
    return (await this.readRevisionRecord(workspaceId))?.revision
  }

  /** Read revision and admitted editor heads in one metadata-only IndexedDB transaction. */
  async readAdmittedEditorState(workspaceId: string): Promise<{ revision?: string; current: boolean; heads?: string[] }> {
    if (typeof indexedDB === "undefined") {
      return { revision: readLocalJournalReference(workspaceId).revision, current: false }
    }
    const transaction = (await openWorkspaceJournal()).transaction(["revisions", "snapshots"], "readonly")
    const done = transactionDone(transaction)
    const row = await requestResult(transaction.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision | undefined
    const current = Boolean(row?.workspaceEngine && row.editorRevision === row.revision)
    const snapshot = current
      ? await requestResult(transaction.objectStore("snapshots").get(workspaceId)) as StoredWorkspaceSnapshot | undefined
      : undefined
    await done
    return {
      revision: row?.revision,
      current: Boolean(current && snapshot && Array.isArray(snapshot.heads)),
      heads: snapshot?.heads ? [...snapshot.heads].sort() : undefined,
    }
  }

  async matchesEditorProjection(workspaceId: string, expectedRevision: string | undefined, expectedHeads?: readonly string[]): Promise<boolean> {
    const state = await this.readAdmittedEditorState(workspaceId)
    if (state.revision === expectedRevision) return true
    if (!state.current || !state.heads || !expectedHeads) return false
    return state.heads.join() === [...expectedHeads].sort().join()
  }

  async readWorkspaceEngineCheckpoint(workspaceId: string): Promise<WorkspaceEngineCheckpoint | undefined> {
    if (typeof indexedDB === "undefined") return
    return (await this.readRevisionRecord(workspaceId))?.workspaceEngine
  }

  protected async readRevisionRecord(workspaceId: string) {
    const transaction = (await openWorkspaceJournal()).transaction("revisions", "readonly")
    const done = transactionDone(transaction)
    const row = await requestResult(transaction.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision | undefined
    await done
    return row
  }

  /** Saves work already verified under the workspace lock. Only validated delta writes carry it forward. */
  async rememberStartupAdmission(workspaceId: string, revision: string,
    admission: Pick<WorkspaceStartupAdmission, "policy" | "authorityHash" | "heads" | "needsReview">,
    validatedFrontier?: WorkspaceDeltaFrontier): Promise<void> {
    if (typeof indexedDB === "undefined") return
    const [snapshot, frontier] = await Promise.all([readWorkspaceBasisSnapshot(workspaceId), this.delta.frontier(workspaceId)])
    if (!snapshot || snapshot.receivedHistory) return
    if (frontier?.invalidated && (!validatedFrontier || canonicalizeJson(frontier) !== canonicalizeJson(validatedFrontier))) return
    const startupAdmission: WorkspaceStartupAdmission = { ...admission, projectionHash: await sha256Base64Url(snapshot.bytes),
      ...(frontier && frontier.heads.join() === admission.heads.join()
        ? { basisHash: frontier.basisHash } : {}) }
    await this.rememberRevisionProjection(workspaceId, revision, { startupAdmission }, validatedFrontier)
  }

  protected async rememberRevisionProjection(workspaceId: string, revision: string,
    projection: Pick<StoredWorkspaceRevision, "projectionOwner" | "startupAdmission" | "editorRevision">,
    validatedFrontier?: WorkspaceDeltaFrontier): Promise<void> {
    const transaction = (await openWorkspaceJournal()).transaction(
      validatedFrontier ? ["revisions", "frontiers"] : "revisions", "readwrite")
    const done = transactionDone(transaction)
    const store = transaction.objectStore("revisions")
    const row = await requestResult(store.get(workspaceId)) as StoredWorkspaceRevision | undefined
    if (row?.revision === revision && validatedFrontier) {
      const frontiers = transaction.objectStore("frontiers")
      const current = await requestResult(frontiers.get(workspaceId)) as WorkspaceDeltaFrontier | undefined
      if (current && canonicalizeJson(current) === canonicalizeJson(validatedFrontier)) {
        frontiers.put({ ...current, invalidated: false })
        store.put({ ...row, ...projection })
      }
    } else if (row?.revision === revision) store.put({ ...row, ...projection })
    await done
  }

  protected async rememberRecoveredEngineProjection(row: StoredWorkspaceRevision, snapshot: StoredWorkspaceSnapshot | undefined,
    admittedBytes: Uint8Array, owner: string, heads: string[]): Promise<void> {
    // Transport updates could drop the marker. Repair only the exact admitted snapshot at the captured revision.
    if (row.editorRevision === row.revision || !snapshot || snapshot.ownerPersonId !== owner ||
        !Array.isArray(snapshot.heads) || snapshot.heads.join() !== heads.join() || !(snapshot.bytes instanceof Uint8Array) ||
        snapshot.bytes.byteLength !== admittedBytes.byteLength || !admittedBytes.every((byte, index) => byte === snapshot.bytes[index])) return
    await this.rememberRevisionProjection(row.workspaceId, row.revision, { editorRevision: row.revision }).catch(() => undefined)
  }

  /** Capture the baseline without materializing a frontier that may need repair. */
  async readWorkspaceBaselineId(workspaceId: string): Promise<string | null> {
    const progress = await this.readHistoryProgressRow(workspaceId)
    if (validHistoryProgress(progress, workspaceId)) return progress.baselineId
    if (typeof window === "undefined") return (await readWorkspaceBasisSnapshot(workspaceId))?.receivedHistory?.baselineId ?? null
    const { readHistoryBaselineIdInWorker } = await import("./sync/workspaceDocumentWorkerClient")
    return readHistoryBaselineIdInWorker(workspaceId)
  }

  /** Initialize one small sentinel from the current snapshot; later reads are metadata-only. */
  async ensureHistoryProgress(workspaceId: string): Promise<StoredHistoryProgress> {
    const existing = await this.readHistoryProgressRow(workspaceId)
    if (validHistoryProgress(existing, workspaceId)) return structuredClone(existing)
    if (typeof window === "undefined") {
      return this.withHistoryProgressMutation(workspaceId, () => this.ensureHistoryProgressLocked(workspaceId))
    }
    const { readHistoryProgressInWorker } = await import("./sync/workspaceDocumentWorkerClient")
    return readHistoryProgressInWorker(workspaceId, "initialize")
  }

  /** Read or conservatively derive progress without persisting metadata. Used inside a live transaction. */
  async historyProgressForRead(workspaceId: string): Promise<StoredHistoryProgress> {
    const existing = await this.readHistoryProgressRow(workspaceId)
    if (validHistoryProgress(existing, workspaceId)) return structuredClone(existing)
    if (typeof window === "undefined") return this.deriveHistoryProgress(workspaceId)
    const { readHistoryProgressInWorker } = await import("./sync/workspaceDocumentWorkerClient")
    return readHistoryProgressInWorker(workspaceId, "read")
  }

  private async readHistoryProgressRow(workspaceId: string): Promise<StoredHistoryProgress | undefined> {
    if (typeof indexedDB === "undefined") return readLocalJournalReference(workspaceId).historyProgress
    const transaction = (await openWorkspaceJournal()).transaction("historyProgress", "readonly")
    const done = transactionDone(transaction)
    const existing = await requestResult(transaction.objectStore("historyProgress").get(workspaceId)) as StoredHistoryProgress | undefined
    await done
    return existing
  }

  private async deriveHistoryProgress(workspaceId: string): Promise<StoredHistoryProgress> {
    const journal = typeof indexedDB === "undefined" ? readLocalJournalReference(workspaceId) : undefined
    const snapshot = await readWorkspaceBasisSnapshot(workspaceId)
    const baselineId = snapshot?.receivedHistory?.baselineId ?? null
    const changes = journal?.changes ?? await this.listChanges(workspaceId)
    const admittedChanges = baselineId ? HISTORY_ACTIVE_CHANGE_LIMIT : Math.min(HISTORY_ACTIVE_CHANGE_LIMIT, changes.length)
    const encodedBytes = baselineId ? HISTORY_ACTIVE_BYTE_LIMIT : Math.min(HISTORY_ACTIVE_BYTE_LIMIT,
      changes.reduce((total, change) => Math.min(HISTORY_ACTIVE_BYTE_LIMIT,
        total + ("bytesBase64" in change ? Math.floor(change.bytesBase64.length * 3 / 4) : change.bytes.byteLength)), 0))
    return { id: workspaceId, workspaceId, baselineId, admittedChanges, encodedBytes }
  }

  private async ensureHistoryProgressLocked(workspaceId: string): Promise<StoredHistoryProgress> {
    if (typeof indexedDB === "undefined") return localHistoryProgress(workspaceId)
    const database = await openWorkspaceJournal()
    const lookup = database.transaction("historyProgress", "readonly")
    const lookupDone = transactionDone(lookup)
    const existing = await requestResult(lookup.objectStore("historyProgress").get(workspaceId)) as StoredHistoryProgress | undefined
    await lookupDone
    if (validHistoryProgress(existing, workspaceId)) return structuredClone(existing)

    const transaction = database.transaction(["historyProgress", "snapshots", "changes", "revisions"], "readwrite")
    const done = transactionDone(transaction)
    const [saved, snapshot] = await Promise.all([
      requestResult(transaction.objectStore("historyProgress").get(workspaceId)) as Promise<StoredHistoryProgress | undefined>,
      requestResult(transaction.objectStore("snapshots").get(workspaceId)) as Promise<StoredWorkspaceSnapshot | undefined>,
    ])
    if (validHistoryProgress(saved, workspaceId)) {
      await done
      return structuredClone(saved)
    }
    const baselineId = snapshot?.receivedHistory?.baselineId ?? null
    let admittedChanges = baselineId ? HISTORY_ACTIVE_CHANGE_LIMIT : 0
    let encodedBytes = baselineId ? HISTORY_ACTIVE_BYTE_LIMIT : 0
    if (!baselineId) {
      const changes = transaction.objectStore("changes").index("workspaceId")
      const range = IDBKeyRange.only(workspaceId)
      await new Promise<void>((resolve, reject) => {
        const cursor = changes.openCursor(range)
        cursor.onerror = () => reject(cursor.error ?? new Error("History change metadata could not be read"))
        cursor.onsuccess = () => {
          const value = cursor.result
          if (!value) { resolve(); return }
          const change = value.value as { bytes?: unknown }
          admittedChanges = Math.min(HISTORY_ACTIVE_CHANGE_LIMIT, admittedChanges + 1)
          if (!(change.bytes instanceof Uint8Array)) encodedBytes = HISTORY_ACTIVE_BYTE_LIMIT
          else encodedBytes = Math.min(HISTORY_ACTIVE_BYTE_LIMIT, encodedBytes + change.bytes.byteLength)
          value.continue()
        }
      })
    }
    const row: StoredHistoryProgress = { id: workspaceId, workspaceId, baselineId,
      admittedChanges, encodedBytes }
    transaction.objectStore("historyProgress").put(row)
    advanceWorkspaceRevision(transaction, workspaceId, { projection: "preserve" })
    await done
    return structuredClone(row)
  }
  async claimHistoryTransitionId(workspaceId: string): Promise<{ transitionId: string; previousBaselineId: string | null }> {
    return this.withHistoryProgressMutation(workspaceId, () => this.claimHistoryTransitionIdLocked(workspaceId))
  }

  private async claimHistoryTransitionIdLocked(workspaceId: string): Promise<{ transitionId: string; previousBaselineId: string | null }> {
    const valid = (value: unknown): value is string => typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    const fallback = crypto.randomUUID()
    if (typeof indexedDB === "undefined") {
      let result: { transitionId: string; previousBaselineId: string | null } = { transitionId: fallback, previousBaselineId: null }
      updateLocalJournal(workspaceId, current => {
        const progress = current.historyProgress
        if (!progress) throw new Error("History progress is not initialized")
        if (progress.transitionId !== undefined && !valid(progress.transitionId)) throw new Error("A saved history transition has an invalid identifier")
        const existingTransition = valid(progress.transitionId)
        const transitionId = valid(progress.transitionId) ? progress.transitionId : fallback
        if (valid(progress.transitionId) && !(progress.transitionPreviousBaselineId === null ||
            typeof progress.transitionPreviousBaselineId === "string" && /^[A-Za-z0-9_-]{43}$/.test(progress.transitionPreviousBaselineId))) {
          throw new Error("A saved history transition has an invalid baseline")
        }
        const previousBaselineId = valid(progress.transitionId) ? progress.transitionPreviousBaselineId ?? null : progress.baselineId
        result = { transitionId, previousBaselineId }
        if (existingTransition) return { ...current }
        const next = { ...current, historyProgress: { ...progress, transitionId, transitionPreviousBaselineId: previousBaselineId } }
        next.revision = crypto.randomUUID()
        return next
      })
      return result
    }
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(["historyProgress", "revisions"], "readwrite")
    const done = transactionDone(transaction)
    const current = await requestResult(transaction.objectStore("historyProgress").get(workspaceId)) as StoredHistoryProgress | undefined
    if (current?.transitionId !== undefined && !valid(current.transitionId)) {
      transaction.abort()
      await done.catch(() => undefined)
      throw new Error("A saved history transition has an invalid identifier; keep this device storage and retry recovery")
    }
    if (!validHistoryProgress(current, workspaceId)) {
      transaction.abort()
      await done.catch(() => undefined)
      throw new Error("History progress is not initialized")
    }
    const existingTransition = valid(current.transitionId)
    const transitionId = existingTransition ? current.transitionId! : fallback
    const previousBaselineId = existingTransition ? current.transitionPreviousBaselineId ?? null : current.baselineId
    if (previousBaselineId !== null && !/^[A-Za-z0-9_-]{43}$/.test(previousBaselineId)) {
      transaction.abort()
      await done.catch(() => undefined)
      throw new Error("History transition baseline is malformed")
    }
    if (!existingTransition) {
      transaction.objectStore("historyProgress").put({ ...current, transitionId,
        transitionPreviousBaselineId: previousBaselineId })
      advanceWorkspaceRevision(transaction, workspaceId, { projection: "preserve" })
    }
    await done
    return { transitionId, previousBaselineId }
  }
  async completeHistoryTransition(workspaceId: string, transitionId: string): Promise<void> {
    return this.withHistoryProgressMutation(workspaceId, () => this.completeHistoryTransitionLocked(workspaceId, transitionId))
  }

  private async completeHistoryTransitionLocked(workspaceId: string, transitionId: string): Promise<void> {
    if (typeof indexedDB === "undefined") {
      updateLocalJournal(workspaceId, current => {
        const progress = current.historyProgress
        if (!progress || progress.transitionId !== transitionId) throw new Error("History transition changed before completion")
        const completed = { ...progress }
        delete completed.transitionId
        delete completed.transitionPreviousBaselineId
        const next = { ...current, historyProgress: completed, revision: crypto.randomUUID() }
        return next
      })
      return
    }
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(["historyProgress", "revisions"], "readwrite")
    const done = transactionDone(transaction)
    const progress = await requestResult(transaction.objectStore("historyProgress").get(workspaceId)) as StoredHistoryProgress | undefined
    if (!validHistoryProgress(progress, workspaceId) || progress.transitionId !== transitionId) {
      transaction.abort()
      await done.catch(() => undefined)
      throw new Error("History transition changed before completion")
    }
    const completed = { ...progress }
    delete completed.transitionId
    delete completed.transitionPreviousBaselineId
    transaction.objectStore("historyProgress").put(completed)
    advanceWorkspaceRevision(transaction, workspaceId, { projection: "preserve" })
    await done
  }
  protected async installDeltaBasis(snapshot: StoredWorkspaceSnapshot, frontier: WorkspaceDeltaFrontier,
    authorizations: WorkspaceChangeAuthorization[], doc: Automerge.Doc<WorkspaceDocumentV2>, expectedRevision: string | null,
    ensureCurrent: () => void, nextRevision: string) {
    this.checkDeltaWrites()
    const installed = await (await this.delta.journal()).install(snapshot, frontier, authorizations, expectedRevision, ensureCurrent, nextRevision)
    if (installed) this.delta.remember({ basis: snapshot, frontier, deltas: [] }, doc)
    return installed
  }
  protected async commitDelta(frontier: WorkspaceDeltaFrontier, delta: StoredWorkspaceDelta, doc: Automerge.Doc<WorkspaceDocumentV2>, expectedRevision: string | null,
    ensureCurrent: () => void) {
    this.checkDeltaWrites()
    return this.delta.append(frontier, delta, doc, expectedRevision, ensureCurrent)
  }
  async hasCausalEvidence(workspaceId: string) {
    return Boolean(await this.delta.frontier(workspaceId) || (await readWorkspaceBasisSnapshot(workspaceId))?.causalEvidence)
  }
  async readCausalReviewHint(workspaceId: string): Promise<boolean | undefined> {
    const frontier = await this.delta.frontier(workspaceId)
    if (frontier && !frontier.invalidated) return false
    if (!frontier?.invalidated && typeof indexedDB !== "undefined") {
      const result = (await this.readRevisionRecord(workspaceId))?.startupAdmission?.needsReview
      if (typeof result === "boolean") return result
    }
  }

  async loadCausalBytes(workspaceId: string): Promise<Uint8Array | undefined> {
    return await this.delta.readAdmittedBytes(workspaceId) ?? (await this.loadCausalEvidence(workspaceId))?.bytes
  }

  async loadCausalEvidence(workspaceId: string): Promise<StoredCausalEvidence | null> {
    const snapshot = await readWorkspaceSnapshot(workspaceId)
    const evidence = cloneCausalEvidence(snapshot?.causalEvidence)
    if (!evidence) return null
    const frontier = await this.delta.frontier(workspaceId)
    if (frontier && !frontier.invalidated) return evidence
    const journal = await this.listChanges(workspaceId)
    if (!journal.length || !journalNeedsRawEvidence(evidence, journal)) return evidence
    const changes = journal.map(({ changeHash, bytes }) => ({ changeHash, bytes }))
    const { inspectDocument } = await import("./sync/workspaceDocumentWorkerClient")
    const extended = await inspectDocument({ kind: "raw-evidence", bytes: evidence.bytes, changes })
    return extended ? { ...evidence, bytes: extended, admissionCheckpoint: undefined } : evidence
  }

  protected async clearDeltaRows(transaction: IDBTransaction, workspaceId: string) {
    transaction.objectStore("frontiers").delete(workspaceId)
    const deltas = transaction.objectStore("deltas")
    const keys = await requestResult(deltas.index("workspaceId").getAllKeys(workspaceId))
    for (const key of keys) deltas.delete(key)
  }

  protected async invalidateDeltaFrontier(transaction: IDBTransaction, workspaceId: string) {
    const frontiers = transaction.objectStore("frontiers")
    const frontier = await requestResult(frontiers.get(workspaceId)) as WorkspaceDeltaFrontier | undefined
    if (frontier) frontiers.put({ ...frontier, invalidated: true })
  }

  protected async readJournalRecord<T>(storeName: "receipts" | "proofs", key: string) {
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(storeName, "readonly")
    const done = transactionDone(transaction)
    const record = await requestResult(transaction.objectStore(storeName).get(key)) as T | undefined
    await done
    return record
  }
}
