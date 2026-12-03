import { blindHash, inventoryBlindObjects, downloadBlindObject, uploadBlindObject, verifyBlindReceipt, type BlindReceipt, type BlindAccess } from "./blindClient"
import { decodeBlindBytes, encodeBlindBytes, encryptBlindObject, decryptBlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindCheckpointRequest, submitBlindCheckpoint } from "./blindCheckpoint"
import { canonicalizeJson } from "../domain/identityCrypto"
import { ReplicaEngine, emptyReplicaState, type ReplicaState } from "@meta-uber/mesh-replication/replica-engine"
import type { BlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import type { AttachmentLocator, PeerHistoryBackup, WorkspaceDeltaBase, WorkspaceHistorySnapshot, WorkspaceReplicaSnapshot } from "../product-replica"
import { openWithReplicaContentKeys } from "./replicaContentKeys"
import { PendingHistoryUpload, pushWithCheckpointRefresh, uploadWithCheckpointEvidence } from "./rustyCheckpointRecovery"

import type { BlindReplicaConfig } from "../product-replica"
import type { BoardReplicaRead } from "./replicationHealth"
export type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig } from "../product-replica"
export type PrivateReplicaConflictSummary = { origin: string; scopeId: string; workspaceIds: string[]; identityState: boolean }
export type BlindReplicaStore = {
  read: (id: string) => Promise<Uint8Array>
  authorization: (bytes: Uint8Array, id: string) => Promise<unknown>
  merge: (id: string, bytes: Uint8Array, authorization: unknown) => Promise<void>
  readChat: (id: string) => Promise<unknown>
  mergeChat: (id: string, chat: unknown) => Promise<void>
  persist: (config: BlindReplicaConfig) => Promise<void>
  replicaBinding?: string
  readReplicaProgress?: () => Promise<ReplicaState<BlindObject>>
  persistReplicaProgress?: (expected: number, next: ReplicaState<BlindObject>) => Promise<void>
  runExclusive?: <T>(operation: () => Promise<T>) => Promise<T>
  ensureCurrent?: () => void | Promise<void>
  ensureIdentity?: () => void
  documentRevision?: (bytes: Uint8Array) => Promise<string>
  readSnapshotRevision?: (id: string) => Promise<string | undefined>
  readAttachments?: (id: string) => Promise<AttachmentLocator[]>
  mergeAttachments?: (id: string, locators: AttachmentLocator[]) => Promise<void>
  readAttachmentRevision?: (id: string) => Promise<string | undefined>
  readHistoryRevision?: (id: string) => Promise<string | undefined>
  coversArchivedDelta?: (workspaceId: string, hashes: readonly string[]) => Promise<boolean>
  prepareAttachments?: () => Promise<void>
  /** True when a saved file transfer still needs its retry. Absent means this replica has no file retry queue. */
  attachmentRetryPending?: () => Promise<boolean>
  /** Owner-signed compact history descriptor. */
  readHistoryBaseline?: (id: string) => Promise<WorkspaceHistorySnapshot | undefined>
  /** Include a storage route only after every archived generation is covered. */
  readHistoryArchive?: (id: string, history: WorkspaceHistorySnapshot) => Promise<PeerHistoryBackup | undefined>
  prepareHistoryArchive?: () => void
  /** Admit the compact basis and tail, or report that the document is already covered by the verified archive. */
  receiveHistoryBaseline?: (id: string, document: Uint8Array, authorization: unknown, history: unknown,
    historyArchive?: unknown, rejectedRequestId?: string) => Promise<void | "archived">
  checkpointAllowed?: (request?: BlindCheckpointRequest) => Promise<boolean>
  prepareCheckpoint?: (bytes: Uint8Array, object: Awaited<ReturnType<typeof encryptBlindObject>>, expectedSequence: number) => Promise<BlindCheckpointRequest | undefined>
  diagnostic?: (event: string, detail: Record<string, unknown>) => void
  operation?: <T>(name: string, operation: () => Promise<T>) => Promise<T>
}
type Transport = { inventory: typeof inventoryBlindObjects; download: typeof downloadBlindObject; upload: (access: BlindAccess, object: BlindObject, requestId: string, observedSequence?: number) => Promise<BlindReceipt>; checkpoint?: typeof submitBlindCheckpoint }
type Snapshot = WorkspaceReplicaSnapshot
const maximumPlaintextBytes = 16 * 1024 * 1024 - 16

function encodeSnapshotWithinLimit(snapshot: Snapshot): Uint8Array | undefined {
  const json = canonicalizeJson(snapshot)
  if (json.length > maximumPlaintextBytes) return undefined
  const bytes = new TextEncoder().encode(json)
  return bytes.length <= maximumPlaintextBytes ? bytes : undefined
}

function encodeSnapshot(snapshot: Snapshot, history: WorkspaceHistorySnapshot | undefined): Uint8Array {
  const inline = encodeSnapshotWithinLimit(snapshot)
  if (inline) return inline
  if (snapshot.historyArchive !== undefined && history && "proofs" in history) {
    snapshot.version = 4
    snapshot.history = { kind: "archive-reference", signedJson: history.signedJson }
    const referenced = encodeSnapshotWithinLimit(snapshot)
    if (referenced) return referenced
  }
  throw new Error("Workspace snapshot exceeds Rusty object limit")
}
type ContentParts = { document: string; authority: string; chat: string; attachments?: string; history?: string; revision?: string }
function changedParts(parts: ContentParts, previous?: ContentParts): string[] {
  if (!previous) return []
  const changed: string[] = (["document", "authority", "chat", "attachments", "history"] as const).filter(key => parts[key] !== previous[key])
  if (changed.includes("document") && previous.revision !== undefined && parts.revision === previous.revision) changed[changed.indexOf("document")] = "encoding"
  return changed
}
function uploadPhase(retry: boolean, known: boolean): string { return retry ? "retry" : known ? "changed" : "initial" }
async function readAttachmentLocators(value: unknown): Promise<AttachmentLocator[]> {
  if (value === undefined) return []
  return (await import("../product-replica")).parseAttachmentLocators(value)
}

/** Rusty supplies opaque bytes. Only the existing signed causal admission may merge them. */
export class BlindReplica {
  private receivedHash: string | undefined
  private previousParts: ContentParts | undefined
  private receivedParts: ContentParts | undefined
  private retainedObjects = 0
  private checkpointSequence = 0
  private checkpointPending: { hash: string; parts: ContentParts; bytes: number; request: BlindCheckpointRequest } | undefined
  private engine: ReplicaEngine<Uint8Array, BlindObject, BlindReceipt>
  private memoryProgress: ReplicaState<BlindObject>
  private readonly accessBinding: string
  private capturedParts?: ContentParts
  private capturedHash?: string
  private freshUpload = false
  private capturedDeltaBase?: WorkspaceDeltaBase
  private uploadedDeltaBase?: WorkspaceDeltaBase
  private onFirstDownload?: () => void
  private rejectedRequestId?: string
  private operations: Promise<unknown> = Promise.resolve()
  constructor(private readonly config: BlindReplicaConfig, private readonly store: BlindReplicaStore,
    private readonly transport: Transport = { inventory: inventoryBlindObjects, download: downloadBlindObject, upload: uploadBlindObject,
      checkpoint: async (access, request) => (await import("./blindCheckpoint")).submitBlindCheckpoint(access, request) }) {
    this.accessBinding = this.credentialBinding()
    const binding = store.replicaBinding ?? this.accessBinding
    this.memoryProgress = emptyReplicaState(binding, config.cursor, config.lastUploaded)
    this.engine = this.createEngine()
  }

  private createEngine() {
    const { config, store, transport } = this
    return new ReplicaEngine(store.replicaBinding ?? this.accessBinding, {
      repository: { read: () => this.readProgress(), commit: (expected, next) => this.persistProgress(expected, next) },
      content: { revision: () => this.snapshotRevision(), capture: () => this.phase("snapshot", () => this.captureSnapshot()),
        seal: plaintext => this.phase("encrypt", () => encryptBlindObject(config.scopeId, config.keyEpoch, decodeBlindBytes(config.contentKey), plaintext)) },
      transport: { inventory: cursor => this.phase("inventory", () => transport.inventory({ ...config }, cursor)),
        download: id => {
          // The engine has validated the inventory before requesting its first unapplied object.
          const notify = this.onFirstDownload
          this.onFirstDownload = undefined
          notify?.()
          return this.phase("download", () => transport.download({ ...config }, id))
        },
        upload: (object, requestId, observedSequence) => this.upload(object, requestId, observedSequence) },
      admit: object => this.receiveSnapshot(object),
      verifyReceipt: (receipt, object, requestId) => verifyBlindReceipt(receipt, config, object, requestId),
      guard: () => this.ensureCurrent(),
      observe: (_event, detail) => this.observeProgress(detail),
    })
  }

  private credentialBinding(): string {
    const config = this.config
    const fields: unknown[] = [config.origin, config.workspaceId, config.scopeId, config.keyEpoch, config.policyRevision,
      config.servicePublicKey, config.readToken, config.writeToken, config.contentKey, config.preferenceRevision]
    if (config.historicalContentKeys) fields.push({ historicalContentKeys: config.historicalContentKeys })
    if (config.historicalContentKeyVariants) fields.push({ historicalContentKeyVariants: config.historicalContentKeyVariants })
    return canonicalizeJson(fields)
  }

  private async ensureCurrent() {
    if (this.credentialBinding() !== this.accessBinding) throw new Error("Rusty credential binding changed during replication")
    await this.store.ensureCurrent?.()
  }

  private async readProgress() { return this.store.readReplicaProgress ? this.store.readReplicaProgress() : this.memoryProgress }

  /** One empty inventory already ran. Skip snapshot and file preparation only while that durable upload is still current. */
  private async currentUploadNeedsNoWrite(): Promise<boolean> {
    const inventory = this.engine.inventoryStatus()
    if (!inventory || inventory.objects.length > 0 || inventory.hasMore) return false
    if (await this.store.attachmentRetryPending?.()) return false
    return this.uploadedRevisionIsCurrent()
  }

  private async uploadedRevisionIsCurrent(): Promise<boolean> {
    const progress = await this.readProgress()
    if (progress.pending || !progress.lastUploaded || !progress.uploadedRevision) return false
    await this.ensureCurrent()
    const revision = await this.snapshotRevision()
    if (!revision || revision !== progress.uploadedRevision || await this.snapshotRevision() !== revision) return false
    const latest = await this.readProgress()
    if (latest.pending || latest.uploadedRevision !== progress.uploadedRevision || latest.generation !== progress.generation) return false
    await this.ensureCurrent()
    return true
  }

  private async persistProgress(expected: number, next: ReplicaState<BlindObject>) {
    if (this.store.persistReplicaProgress) await this.store.persistReplicaProgress(expected, next)
    else {
      if (this.memoryProgress.generation !== expected) throw new Error("Replica progress changed during persistence")
      await this.store.persist({ ...this.config, cursor: next.cursor, lastUploaded: next.lastUploaded })
      this.memoryProgress = structuredClone(next)
    }
    this.config.cursor = next.cursor
    this.config.lastUploaded = next.lastUploaded
  }

  private schedule<T>(run: () => Promise<T>): Promise<T> {
    const exclusive = () => this.store.runExclusive ? this.store.runExclusive(run) : run()
    const next = this.operations.then(exclusive, exclusive)
    this.operations = next.then(() => undefined, () => undefined)
    return next
  }

  pull(): Promise<boolean> { return this.schedule(() => this.pullNow()) }

  private async pullNow(observeRead?: (result: BoardReplicaRead) => void, rejectedRequestId?: string): Promise<boolean> {
    const checkedAt = Date.now()
    this.onFirstDownload = observeRead && (() => observeRead({ phase: "catching-up" }))
    this.rejectedRequestId = rejectedRequestId
    const caughtUp = await this.engine.pull().catch(cause => {
      if (!(cause instanceof PendingHistoryUpload)) observeRead?.({ phase: "unavailable" })
      throw cause
    }).finally(() => {
      this.onFirstDownload = undefined
      this.rejectedRequestId = undefined
    })
    if (!caughtUp) return false
    const inventory = this.engine.inventoryStatus()
    if (inventory) {
      this.retainedObjects = inventory.objectCount ?? 0
      this.checkpointSequence = inventory.maxSequence ?? inventory.cursor
    }
    observeRead?.({ phase: "checked", checkedAt })
    return true
  }

  push(): Promise<void> { return this.schedule(async () => { await this.store.prepareAttachments?.(); await this.pushNow() }) }

  private requireWriter(): void {
    if (this.config.boardAccess?.mode === "read") throw new Error("Board storage access is read-only")
  }

  private pushNow(observeRead?: (result: BoardReplicaRead) => void): Promise<boolean> {
    return pushWithCheckpointRefresh({ guard: () => this.ensureCurrent(), read: () => this.readProgress(),
      commit: (expected, next) => this.persistProgress(expected, next),
      pull: rejectedRequestId => this.pullNow(observeRead, rejectedRequestId), push: () => this.engine.push(),
      restart: () => { this.engine = this.createEngine() },
      diagnostic: phase => this.observe(`mesh.rusty.checkpoint.refresh.${phase}`, { phase: "refresh_checkpoint_generation" }) })
  }

  /** Maintenance retries saved ciphertext without preparing attachments or serializing a fresh snapshot. */
  drainPending(): Promise<boolean> { return this.schedule(() => { this.requireWriter(); return this.engine.drainPending() }) }

  /** Confirm the current locator index as well as any older uncertain upload before file coverage completes. */
  flushCurrentSnapshot(): Promise<void> {
    return this.schedule(async () => {
      for (let attempt = 0; attempt < 4; attempt++) if (await this.pushNow()) return
      throw new Error("Board is still changing. File backup will retry.")
    })
  }

  private async snapshotRevision(): Promise<string | undefined> {
    try {
      const revision = await this.store.readSnapshotRevision?.(this.config.workspaceId)
      const attachments = await this.store.readAttachmentRevision?.(this.config.workspaceId)
      const history = await this.store.readHistoryRevision?.(this.config.workspaceId)
      if (revision === undefined) return
      if (history !== undefined) return canonicalizeJson([revision, attachments ?? null, history])
      return attachments === undefined ? revision : canonicalizeJson([revision, attachments])
    }
    catch (error) {
      this.observe("mesh.rusty.revision.failed", { phase: "revision", errorCode: "snapshot_revision_unavailable", error })
      return undefined
    }
  }

  private async captureSnapshot() {
    const captured = await this.snapshot()
    const parts = captured.hash === this.capturedHash && this.capturedParts
      ? this.capturedParts
      : await this.parts(captured.snapshot)
    const { prepareWorkspaceReplicaDelta } = await import("../product-replica")
    const { base, delta } = await prepareWorkspaceReplicaDelta(captured.snapshot, this.uploadedDeltaBase)
    const plaintext = delta && delta.length <= maximumPlaintextBytes ? delta : captured.plaintext
    this.capturedDeltaBase = base
    this.capturedParts = parts
    this.capturedHash = captured.hash
    this.freshUpload = true
    return { hash: captured.hash, bytes: plaintext.length, payload: plaintext, identity: this.contentIdentity(this.capturedParts) }
  }

  private contentIdentity(parts: ContentParts): string {
    const values = [parts.revision ?? parts.document, parts.authority, parts.chat]
    if (parts.attachments !== undefined) values.push(parts.attachments)
    if (parts.history !== undefined) values.push(parts.history)
    return canonicalizeJson(values)
  }

  private async receiveSnapshot(object: BlindObject) {
    const plaintext = await this.phase("decrypt", () => openWithReplicaContentKeys(this.config, object.keyEpoch,
      key => decryptBlindObject(object, this.config.scopeId, object.keyEpoch, decodeBlindBytes(key))))
    if (plaintext.length > maximumPlaintextBytes) throw new Error("Encrypted snapshot exceeds client limit")
    const { readWorkspaceReplicaSnapshot } = await import("../product-replica")
    const snapshot = await readWorkspaceReplicaSnapshot(plaintext, this.config.workspaceId, () => this.store.read(this.config.workspaceId),
      hashes => this.store.coversArchivedDelta?.(this.config.workspaceId, hashes) ?? Promise.resolve(false))
    const attachments = await readAttachmentLocators(snapshot.attachments)
    if (attachments.length && !this.store.mergeAttachments) throw new Error("Attachment index reader upgrade required")
    const admission = "archived" in snapshot ? "archived" : await this.admitSnapshotDocument(snapshot)
    if (snapshot.chat != null) await this.phase("chat-merge", () => this.store.mergeChat(this.config.workspaceId, snapshot.chat))
    if (attachments.length) await this.store.mergeAttachments!(this.config.workspaceId, attachments)
    if ("archived" in snapshot || admission === "archived") return { hash: await blindHash(plaintext) }
    this.receivedHash = await blindHash(new TextEncoder().encode(canonicalizeJson(snapshot)))
    this.receivedParts = await this.parts(snapshot)
    return { hash: this.receivedHash, identity: this.contentIdentity(this.receivedParts) }
  }

  private admitSnapshotDocument(snapshot: Snapshot) {
    const document = decodeBlindBytes(snapshot.document)
    if (snapshot.history === undefined) {
      return this.phase("admission-merge", () => this.store.merge(this.config.workspaceId, document, snapshot.authorization))
    }
    const receive = this.store.receiveHistoryBaseline
    if (!receive) throw new Error("History baseline reader upgrade required")
    return this.phase("history-admission", () => receive(this.config.workspaceId, document,
      snapshot.authorization, snapshot.history, snapshot.historyArchive, this.rejectedRequestId))
  }

  private async upload(object: BlindObject, requestId: string, observedSequence: number): Promise<BlindReceipt> {
    const changedFields = changedParts(this.capturedParts ?? this.previousParts ?? this.receivedParts ?? { document: "", authority: "", chat: "" }, this.previousParts ?? this.receivedParts)
    const phase = uploadPhase(!this.freshUpload, this.previousParts !== undefined || this.receivedParts !== undefined)
    this.freshUpload = false
    this.observe("mesh.rusty.upload.started", { phase, changedFields })
    try { return await uploadWithCheckpointEvidence({ object, requestId, observedSequence },
      () => this.transport.upload({ ...this.config }, object, requestId, observedSequence)) }
    catch (error) { this.observe("mesh.rusty.upload.failed", { phase: "delivery", error }); throw error }
  }

  private observeProgress(detail: Record<string, unknown>) {
    const changedFields = this.capturedParts ? changedParts(this.capturedParts, this.previousParts ?? this.receivedParts) : []
    if (detail.phase === "uploaded" || detail.phase === "already-stored") this.uploadedDeltaBase = this.capturedDeltaBase
    if (detail.phase === "uploaded") {
      this.previousParts = this.capturedParts ?? this.previousParts
      this.observe("mesh.rusty.upload.completed", { phase: "changed", changedFields, bytes: detail.bytes })
    } else {
      const phase = changedFields.length === 1 && changedFields[0] === "encoding" ? "encoding_unchanged_state"
        : detail.phase === "already-stored" && this.capturedHash === this.receivedHash ? "remote_already_stored" : "unchanged"
      this.observe("mesh.rusty.upload.skipped", { phase, bytes: detail.bytes })
      if (detail.phase === "already-stored") this.previousParts = this.capturedParts
    }
    this.freshUpload = false
  }

  private async snapshot(capturedHistory?: { value: WorkspaceHistorySnapshot | undefined }) {
    const { workspaceId } = this.config
    const history = capturedHistory ? capturedHistory.value : await this.store.readHistoryBaseline?.(workspaceId)
    const bytes = await this.store.read(workspaceId)
    const snapshot: Snapshot = { version: 1, workspaceId, document: encodeBlindBytes(bytes),
      authorization: await this.store.authorization(bytes, workspaceId), chat: await this.store.readChat(workspaceId) }
    if (history !== undefined) {
      snapshot.history = history
      snapshot.version = 2
      const archive = await this.store.readHistoryArchive?.(workspaceId, history)
      if (archive) snapshot.historyArchive = archive
    }
    const attachments = await readAttachmentLocators(await this.store.readAttachments?.(workspaceId))
    if (attachments.length) snapshot.attachments = attachments
    if ((await this.store.readHistoryBaseline?.(workspaceId))?.signedJson !== history?.signedJson) {
      throw new Error("History changed during storage backup")
    }
    const plaintext = encodeSnapshot(snapshot, history)
    return { bytes, snapshot, plaintext, hash: await blindHash(plaintext) }
  }

  private async mayReplaceRetainedSnapshots(): Promise<boolean> {
    if (!this.store.prepareCheckpoint || !this.store.checkpointAllowed || !this.transport.checkpoint) return false
    if (this.checkpointPending) return true
    if (this.retainedObjects < 8) return false
    try {
      const history = await this.store.readHistoryBaseline?.(this.config.workspaceId)
      // An inline attestation does not cover the original archive. Keep the
      // remote objects and avoid revalidating all local history on each poll.
      return !history || "basis" in history
    } catch {
      // A failed probe leaves eligibility open. The guarded preparation below
      // still has to read and validate the current history before replacement.
      return true
    }
  }

  private async prepareCheckpointState(): Promise<boolean> {
    if ((await this.readProgress()).pending) return false
    const allowed = this.store.checkpointAllowed!
    if (!await allowed(this.checkpointPending?.request)) {
      this.checkpointPending = undefined
      this.observe("mesh.rusty.checkpoint.skipped", { phase: "admission_incomplete" })
      return false
    }
    if ((this.checkpointPending?.request.authorization.payload.expiresAt ?? Infinity) <= Date.now()) this.checkpointPending = undefined
    if (!this.checkpointPending) {
      // An inline owner attestation opens the board but does not contain its original archive.
      const history = await this.store.readHistoryBaseline?.(this.config.workspaceId)
      if (history && !("basis" in history)) return false
      const { bytes, snapshot, plaintext, hash } = await this.snapshot({ value: history })
      const object = await encryptBlindObject(this.config.scopeId, this.config.keyEpoch, decodeBlindBytes(this.config.contentKey), plaintext)
      const request = await this.store.prepareCheckpoint!(bytes, object, this.checkpointSequence)
      if (!request) return false
      this.checkpointPending = { hash, request, bytes: plaintext.length, parts: await this.parts(snapshot) }
    }
    // Signatures do not override local ownership/admission changes during preparation.
    if (!await allowed(this.checkpointPending.request)) { this.checkpointPending = undefined; return false }
    return true
  }

  private async checkpoint(): Promise<"skipped" | "completed" | "conflict"> {
    if (!await this.prepareCheckpointState()) return "skipped"
    const pending = this.checkpointPending!
    this.observe("mesh.rusty.checkpoint.started", { phase: "replacement", bytes: pending.bytes })
    let sequence: number
    try { sequence = (await this.transport.checkpoint!(this.config, pending.request)).payload.sequence }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "checkpoint_conflict") {
        this.checkpointPending = undefined
        this.observe("mesh.rusty.checkpoint.skipped", { phase: "concurrent_writer" })
        return "conflict"
      }
      this.observe("mesh.rusty.checkpoint.failed", { phase: "delivery", bytes: pending.bytes, error })
      throw error
    }
    const progress = await this.readProgress()
    if (progress.pending) throw new Error("Pending Rusty upload must complete before checkpoint activation")
    await this.persistProgress(progress.generation, { ...progress, generation: progress.generation + 1,
      cursor: Math.max(progress.cursor, sequence), lastUploaded: pending.hash, uploadedRevision: undefined,
      contentIdentity: this.contentIdentity(pending.parts) })
    this.previousParts = pending.parts
    this.checkpointPending = undefined
    this.retainedObjects = 1
    this.observe("mesh.rusty.checkpoint.completed", { phase: "replacement", bytes: pending.bytes })
    return "completed"
  }

  private async parts(snapshot: Snapshot): Promise<ContentParts> {
    if (typeof snapshot.document !== "string") throw new Error("Encrypted snapshot does not match this workspace")
    const [document, authority, chat, revision, history] = await Promise.all([
      blindHash(new TextEncoder().encode(snapshot.document)),
      blindHash(new TextEncoder().encode(canonicalizeJson(snapshot.authorization))),
      blindHash(new TextEncoder().encode(canonicalizeJson(snapshot.chat))),
      this.documentRevision(decodeBlindBytes(snapshot.document)),
      historyIdentity(snapshot),
    ])
    const attachments = snapshot.attachments?.length ? await blindHash(new TextEncoder().encode(canonicalizeJson(snapshot.attachments))) : undefined
    return { document, authority, chat, ...(revision !== undefined ? { revision } : {}), ...(attachments !== undefined ? { attachments } : {}),
      ...(history !== undefined ? { history } : {}) }
  }

  private async documentRevision(bytes: Uint8Array): Promise<string | undefined> {
    try { return await this.store.documentRevision?.(bytes) }
    catch (error) {
      const errorCode = error instanceof RangeError ? "revision_invalid_document" : error instanceof TypeError ? "revision_invalid_type" : "revision_unavailable"
      this.observe("mesh.rusty.revision.failed", { phase: "revision", errorCode, error })
      return undefined
    }
  }

  private observe(event: string, detail: Record<string, unknown>) {
    try { this.store.diagnostic?.(event, { workspaceId: this.config.workspaceId, entityType: "scope", entityId: this.config.scopeId, component: "rusty", operation: event.includes("checkpoint") ? "checkpoint" : event.includes("revision") ? "revision" : "upload", ...detail }) }
    catch { /* Diagnostic failures must not affect durable replication. */ }
  }

  private phase<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const run = async () => {
      try { return await operation() }
      catch (error) { this.observe(`mesh.rusty.${name}.failed`, { phase: name, operation: name, error }); throw error }
    }
    return this.store.operation ? this.store.operation(`rusty.${name}`, run) : run()
  }

  private async pullForSync(observeRead?: (result: BoardReplicaRead) => void): Promise<boolean> {
    try { return await this.pullNow(observeRead) }
    catch (error) {
      if (!(error instanceof PendingHistoryUpload) || this.config.boardAccess?.mode === "read") throw error
      await this.pushNow(observeRead).catch(retryError => {
        observeRead?.({ phase: "unavailable" })
        throw retryError
      })
      return this.pullNow(observeRead)
    }
  }

  sync(observeRead?: (result: BoardReplicaRead) => void): Promise<boolean> {
    return this.schedule(async () => {
      const caughtUp = await this.pullForSync(observeRead)
      if (this.config.boardAccess?.mode === "read") return caughtUp
      if (caughtUp) this.store.prepareHistoryArchive?.()
      const replaceRetained = caughtUp && await this.mayReplaceRetainedSnapshots()
      if (caughtUp && !replaceRetained && await this.currentUploadNeedsNoWrite()) return true
      await this.store.prepareAttachments?.()
      if (replaceRetained) {
        const result = await this.checkpoint()
        if (result === "conflict") return false
        if (result === "completed") return true
      }
      const uploaded = await this.pushNow(observeRead)
      return caughtUp && uploaded
    })
  }
}

function historyIdentity(snapshot: WorkspaceReplicaSnapshot) {
  if (snapshot.history === undefined) return undefined
  const history = snapshot.historyArchive === undefined ? snapshot.history : [snapshot.history, snapshot.historyArchive]
  return blindHash(new TextEncoder().encode(canonicalizeJson(history)))
}
