import { clone, free, getHeads, hasHeads, load, view, type Doc } from "@automerge/automerge/slim"
import { openWorkspaceControlGraph } from "@meta-uber/mesh-replication/open-workspace-history"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import { initializeAutomerge } from "../crdt"
import { createEntityHistoryProjection } from "../domain/history"
import { initializePolicyBrowserRuntime } from "../iroh"
import { defaultStorage } from "../storage"
import { openWorkspaceJournal, readWorkspaceBasisSnapshot, readWorkspaceSnapshot, requestResult, transactionDone,
  type StoredWorkspaceRevision, type StoredWorkspaceSnapshot } from "../storageJournal"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError } from "../workspaceAvailability"
import { readStoredAdmittedWorkspaceBytes, readStoredWorkspaceBytes } from "./historyCheckpointVerification"
import { listWorkspaceAttachments } from "./workspaceAttachments"
import { memberProfileData } from "../domain/avatarData"
import { summarizeWorkspaceDocument } from "./workspaceDocumentSummary"
import type { PeerHistoryReceiveOperation } from "./peerHistoryReceiveWorkerOperation"
import { createWorkspaceInStorage, executeStoredWorkspaceCommand, type WorkspaceCommandRequest, type WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import { createWorkspaceEditorSnapshot, createWorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import { checkStoredDeltaAdmission, readStoredRetainedDeltaBase } from "./workspaceDeltaAdmissionOperation"
import { reclassifyWorkspaceInStorage } from "./workspaceStartupAdmission"
import { updateWorkerTelemetryConsent, type WorkerTelemetryConsent } from "./telemetryConfig"
import { inspectWorkspaceDocument, inspectWorkspaceSnapshotAccess, type StoredAttachmentAccessRequest,
  type WorkspaceDocumentInspection, type WorkspaceDocumentJob, type WorkspaceDocumentOperation,
  type WorkspaceDocumentReply, type WorkspaceDocumentResult } from "./workspaceDocumentInspection"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkspaceDocumentJob | WorkerTelemetryConsent>) => void) | null
  postMessage(response: WorkspaceDocumentReply, transfer?: Transferable[]): void
}

const projectHistory = createEntityHistoryProjection()
type EditorRead = Extract<WorkspaceDocumentOperation, { kind: "stored-editor-snapshot" | "stored-editor-update" }>

async function runDocumentOperation(request: Exclude<WorkspaceDocumentOperation, PeerHistoryReceiveOperation | WorkspaceCommandRequest | WorkspaceGenesisRequest |
  { kind: "workspace-engine" | "incoming-workspace-commit" | "stored-editor-snapshot" | "stored-editor-update" | "stored-access-control-graph" |
    "stored-delta-admission" | "stored-retained-delta-base" | "stored-workspace-reclassification" | "stored-workspace-archive-dates" }>,
  onProgress: (progress: WorkspaceExportProgress) => void):
  Promise<WorkspaceDocumentResult> {
  if (request.kind === "remote-causal-source") {
    const { prepareRemoteCausalSource } = await import("./workspaceCausalSource")
    return prepareRemoteCausalSource(request)
  }
  if (request.kind === "causal-review-dismissal") {
    await initializePolicyBrowserRuntime()
    const { persistReviewDismissal } = await import("./workspaceReviewDismissal")
    await persistReviewDismissal(defaultStorage, request.workspaceId, request.changeHash, request.dismissed)
    return true
  }
  if (request.kind === "stored-causal-preview") {
    const { projectCausalReview } = await import("./workspaceReviewProjection")
    return { causalReview: projectCausalReview(await defaultStorage.loadCausalEvidence(request.workspaceId)) }
  }
  if (request.kind === "stored-materialized-snapshot") {
    return { materializedSnapshot: await readWorkspaceSnapshot(request.workspaceId) }
  }
  if (request.kind === "history-progress") {
    const { workspaceId, mode } = request
    return { historyProgress: mode === "initialize" ? await defaultStorage.ensureHistoryProgress(workspaceId)
      : await defaultStorage.historyProgressForRead(workspaceId) }
  }
  if (request.kind === "stored-identity-board-plan") {
    await initializePolicyBrowserRuntime()
    const { readIdentityBoardOwnership } = await import("./workspaceIdentityBoardPlan")
    return { identityBoardPlan: await readIdentityBoardOwnership(request.profile, request.excludedIds) }
  }
  if (request.kind === "workspace-recovery-admission") {
    await initializePolicyBrowserRuntime()
    const { inspectWorkspaceRecoveryFile } = await import("./workspaceRecoveryWorkerOperations")
    return inspectWorkspaceRecoveryFile(request)
  }
  if (request.kind === "workspace-bundle-export") {
    const { exportStoredWorkspaceBundles } = await import("./workspaceBundleWorkerOperations")
    return exportStoredWorkspaceBundles(request, onProgress)
  }
  if (request.kind === "workspace-bundle-import") {
    const { importWorkspaceBundle } = await import("./workspaceBundleWorkerOperations")
    return importWorkspaceBundle(request.file)
  }
  if (request.kind === "basis-admission") {
    const { admitWorkspaceBasis } = await import("./workspaceBasisAdmission")
    return admitWorkspaceBasis(request.source, request.coordinates, request.mode)
  }
  if (request.kind === "incoming-workspace-preflight") {
    await initializePolicyBrowserRuntime()
    const { checkStoredIncomingWorkspace } = await import("./workspaceIncomingAdmission")
    await checkStoredIncomingWorkspace(request)
    return true
  }
  if (request.kind === "snapshot-access") {
    await initializePolicyBrowserRuntime()
    const { workspaceRole } = await import("./changeAuthorization")
    return inspectWorkspaceSnapshotAccess(request.bytes, doc => workspaceRole(doc, request.profile))
  }
  if (isDocumentInspection(request)) return inspectWorkspaceDocument(request)
  return readStoredDocument(request)
}

function isDocumentInspection(request: Exclude<WorkspaceDocumentOperation, { kind: "snapshot-access" }>):
  request is WorkspaceDocumentInspection {
  return "bytes" in request
}

async function readStoredDocument(request: Extract<WorkspaceDocumentOperation,
  { kind: "stored-bytes" | "stored-admitted-bytes" | "stored-owner" | "stored-workspace-access" | "stored-attachments" |
    "stored-frontier" | "stored-workspace-summary" | "stored-replica-automation-routes" | "stored-attachment-access" |
    "stored-attachment-reference" | "stored-member-profile" | "stored-history-baseline-id" | "item-history" }>):
  Promise<WorkspaceDocumentResult> {
  if (request.kind === "stored-history-baseline-id") return defaultStorage.readWorkspaceBaselineId(request.workspaceId)
  await initializePolicyBrowserRuntime()
  if (request.kind === "stored-bytes") return readStoredWorkspaceBytes(request.workspaceId)
  if (request.kind === "stored-admitted-bytes") return readStoredAdmittedWorkspaceBytes(request.workspaceId)
  if (request.kind === "stored-owner") return await defaultStorage.readWorkspaceOwner(request.workspaceId) ?? null
  const saved = await defaultStorage.loadWorkspaceDoc(request.workspaceId)
  if (!saved) return null
  try {
    if (request.kind === "stored-member-profile") return { memberProfileData: memberProfileData(saved.doc, request.personId) }
    if (request.kind === "stored-attachment-access") return await inspectAttachmentAccess(saved.doc, request)
    if (request.kind === "stored-attachment-reference") {
      const { workspaceBlobDescriptor } = await import("../app/workspaceMetadata")
      return { attachmentReference: workspaceBlobDescriptor(saved.doc, request.blobId) }
    }
    if (request.kind === "stored-replica-automation-routes") {
      const { readReplicaAutomationRoutes } = await import("../domain/replicaAutomationRoutes")
      return { replicaAutomationRoutes: readReplicaAutomationRoutes(saved.doc, request.workspaceId) }
    }
    if (request.kind === "stored-workspace-summary") return await inspectStoredWorkspaceSummary(saved, request.classifyDefault)
    if (request.kind === "stored-frontier") return await storedFrontierCovers(saved.doc, request.heads, request.source)
    if (request.kind === "stored-attachments") return listWorkspaceAttachments(saved.doc)
    if (request.kind === "stored-workspace-access") return await inspectStoredWorkspaceAccess(saved.doc, request)
    return projectItemHistoryAtHeads(saved, request)
  } finally { free(saved.doc) }
}

async function storedFrontierCovers(doc: Doc<WorkspaceDocumentV2>, heads: readonly string[], source?: readonly string[]) {
  if (!source) return hasHeads(doc, [...heads])
  if (!source.length || !hasHeads(doc, [...source])) return false
  const { includesWorkspaceHeads } = await import("../storageCatalog")
  return includesWorkspaceHeads(view(doc, [...source]), [...heads])
}

async function inspectStoredWorkspaceSummary(saved: { doc: Doc<WorkspaceDocumentV2>; heads: string[] }, classifyDefault?: boolean) {
  const summary = summarizeWorkspaceDocument(saved.doc, saved.heads)
  if (classifyDefault) summary.emptyDefault = (await import("../domain/localBoardOwnership")).isEmptyDefaultBoard(saved.doc)
  return summary
}

async function inspectStoredWorkspaceAccess(doc: Doc<WorkspaceDocumentV2>,
  request: Extract<WorkspaceDocumentOperation, { kind: "stored-workspace-access" }>) {
  const { readWorkspaceSigningAuthority, authorityValidationFingerprint, workspaceRole } = await import("./changeAuthorization")
  const authority = await readWorkspaceSigningAuthority(doc.id)
  if (request.authorityFingerprint !== undefined &&
      (authority.invalid || authorityValidationFingerprint(authority.authority) !== request.authorityFingerprint)) {
    throw new Error("Workspace signing authority changed")
  }
  const role = await workspaceRole(doc, request.profile, authority)
  return { workspaceAccess: { role, ownerPersonId: authority.authority?.ownerPersonId ?? doc.ownerPersonId } }
}

function projectItemHistoryAtHeads(saved: { doc: Doc<WorkspaceDocumentV2>; heads: string[] },
  request: Extract<WorkspaceDocumentOperation, { kind: "item-history" }>) {
  if (saved.doc.id !== request.workspaceId || saved.heads.join() !== request.heads.join()) return null
  return projectHistory(saved.doc, request.entityId)
}

async function inspectAttachmentAccess(doc: Doc<WorkspaceDocumentV2>, request: StoredAttachmentAccessRequest) {
  const { assertWorkspaceAttachment } = await import("../app/workspaceMetadata")
  assertWorkspaceAttachment(doc, request.workspaceId, request.reference)
  const attachmentAccess = { id: doc.id, ownerPersonId: doc.ownerPersonId }
  const authorization = request.authorization
  if (!authorization) return { attachmentAccess }
  const { readWorkspaceSigningAuthority, authorityValidationFingerprint, workspaceRole } = await import("./changeAuthorization")
  const current = await readWorkspaceSigningAuthority(doc.id)
  if (current.invalid || authorityValidationFingerprint(current.authority) !== authorization.authorityFingerprint) {
    throw new Error("Attachment authority changed during transfer")
  }
  return { attachmentAccess: { ...attachmentAccess, role: await workspaceRole(doc, authorization.profile, current) } }
}

scope.onmessage = ({ data }) => {
  updateWorkerTelemetryConsent(data.telemetryEnabled === true)
  if ("type" in data) return
  const { id, request } = data
  void initializeAutomerge().then(async () => {
    try {
      const result = await executeJob(id, request)
      scope.postMessage({ id, result }, transferableBuffers(result))
    }
    catch (error) {
      scope.postMessage(operationError(id, error))
    }
  }, error => scope.postMessage({ id, error: String(error), fatal: true }))
}

async function executeJob(id: number, request: WorkspaceDocumentOperation): Promise<WorkspaceDocumentResult> {
  if (request.kind === "workspace-engine") {
    await initializePolicyBrowserRuntime()
    const { evaluateWorkspace } = await import("../vendor/browser-policy/tincanban_browser_policy.js")
    return evaluateWorkspace(request.config, request.initial, request.checkpoint, request.action, request.now)
  }
  if (request.kind === "stored-workspace-archive-dates") {
    const { readLegacyWorkspaceArchiveDates } = await import("../storageCatalog")
    return { archiveDates: await readLegacyWorkspaceArchiveDates(request.workspaceIds) }
  }
  return readOrCommitDocument(id, request)
}

async function readOrCommitDocument(id: number, request: Exclude<WorkspaceDocumentOperation,
  { kind: "workspace-engine" | "stored-workspace-archive-dates" }>): Promise<WorkspaceDocumentResult> {
  if (request.kind === "workspace-genesis") {
    await initializePolicyBrowserRuntime()
    return { editorSnapshot: await createWorkspaceInStorage(request) }
  }
  if (request.kind === "stored-workspace-command") {
    await initializePolicyBrowserRuntime()
    return { editorUpdate: await executeStoredWorkspaceCommand(request) }
  }
  if (request.kind === "peer-history-receive" || request.kind === "peer-history-activate" || request.kind === "peer-history-release") {
    await initializePolicyBrowserRuntime()
    const { runPeerHistoryReceive } = await import("./peerHistoryReceiveWorkerOperation")
    return runPeerHistoryReceive(request)
  }
  if (request.kind === "stored-workspace-reclassification") {
    // Load the admission modules during startup so a later board switch can run offline.
    await Promise.all([
      initializePolicyBrowserRuntime(),
      import("./workspaceDocumentWorkerClient"),
      import("./workspaceAdmissionClient"),
      import("../product-replica"),
      import("../product-replica/workspaceHistoryImport"),
    ])
    return { reclassification: await reclassifyWorkspaceInStorage(request) }
  }
  if (request.kind === "stored-delta-admission" || request.kind === "stored-retained-delta-base") {
    await initializePolicyBrowserRuntime()
    return request.kind === "stored-delta-admission"
      ? { deltaAdmission: await checkStoredDeltaAdmission(request) }
      : { retainedDeltaBase: await readStoredRetainedDeltaBase(request) }
  }
  if (request.kind === "incoming-workspace-commit") {
    await initializePolicyBrowserRuntime()
    const { commitStoredIncomingWorkspace } = await import("./workspaceIncomingCommit")
    return { incomingCommit: await commitStoredIncomingWorkspace(request) }
  }
  if (isEditorRead(request)) return readEditor(request)
  if (request.kind === "stored-access-control-graph") return { accessControlGraph: await readStoredControlGraph(request) }
  return runDocumentOperation(request, progress => scope.postMessage({ id, progress }))
}

function isEditorRead(request: WorkspaceDocumentOperation): request is EditorRead {
  return request.kind === "stored-editor-snapshot" || request.kind === "stored-editor-update"
}

function readEditor(request: EditorRead) {
  if (request.kind === "stored-editor-update") return readStoredEditorUpdate(request.workspaceId, request.heads)
  return withSavedEditor(request.workspaceId, (doc, revision) => ({ editorSnapshot: createWorkspaceEditorSnapshot(doc, revision) }), "revision")
}

async function readStoredControlGraph({ workspaceId, heads, snapshot }: Extract<WorkspaceDocumentOperation, { kind: "stored-access-control-graph" }>) {
  await initializePolicyBrowserRuntime()
  const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
  const unavailable = () => new Error("The requested workspace history is unavailable for access validation. Reload or retry.")
  if (!saved) throw unavailable()
  try {
    if (saved.doc.id !== workspaceId || !heads.length) throw unavailable()
    if (saved.heads.join() === heads.join()) return openWorkspaceControlGraph(saved.doc, snapshot)
    // Fork the admitted view so a shared backend cannot reveal an unadmitted branch.
    const admitted = clone(saved.doc)
    try {
      if (!hasHeads(admitted, heads)) throw unavailable()
      return openWorkspaceControlGraph(view(admitted, heads), snapshot)
    } finally { free(admitted) }
  } finally { free(saved.doc) }
}

async function readStoredEditorUpdate(workspaceId: string, heads: string[]) {
  const projection = await readCommittedEditorProjection(workspaceId)
  if (projection) {
    const doc = load<WorkspaceDocumentV2>(projection.snapshot.bytes)
    try {
      if (doc.id === workspaceId && getHeads(doc).sort().join() === projection.snapshot.heads.join()) {
        return { editorUpdate: createWorkspaceEditorUpdate(doc, projection.revision, heads) }
      }
    } finally { free(doc) }
  }
  return withSavedEditor(workspaceId, (doc, revision) => ({ editorUpdate: createWorkspaceEditorUpdate(doc, revision, heads) }),
    "editor-heads")
}

async function readCommittedEditorProjection(workspaceId: string) {
  const transaction = (await openWorkspaceJournal()).transaction(["revisions", "snapshots"])
  const done = transactionDone(transaction)
  const revision = await requestResult(transaction.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision | undefined
  // Only a writer that stores the SDK checkpoint and its admitted snapshot together marks this revision.
  const snapshot = revision?.workspaceEngine && revision.editorRevision === revision.revision
    ? await requestResult(transaction.objectStore("snapshots").get(workspaceId)) as StoredWorkspaceSnapshot | undefined
    : undefined
  await done
  if (revision && snapshot) return { revision: revision.revision, snapshot }
}

async function withSavedEditor<T extends WorkspaceDocumentResult>(workspaceId: string,
  read: (doc: Doc<WorkspaceDocumentV2>, revision: string | undefined) => T, consistency: "revision" | "editor-heads") {
  await initializePolicyBrowserRuntime()
  for (let attempt = 0; attempt < (consistency === "revision" ? 3 : 1); attempt++) {
    const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
    const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
    if (!saved) return null
    try {
      const current = await defaultStorage.readWorkspaceRevision(workspaceId)
      if (revision === current || consistency === "editor-heads" &&
          (await readWorkspaceBasisSnapshot(workspaceId))?.heads.join() === saved.heads.join()) {
        return read(saved.doc, current)
      }
    } finally {
      free(saved.doc)
    }
  }
  if (consistency === "revision") throw new Error("Saved board changed during restoration. Reload to retry.")
  return null
}

function operationError(id: number, error: unknown): WorkspaceDocumentReply {
  if (error instanceof WorkspaceBoundaryPendingError) return { id, error: error.message, boundaryPending: true }
  if (error instanceof WorkspaceDocumentRejectedError) return { id, error: error.message, rejectedDocument: error.diagnostic }
  return { id, error: error instanceof Error ? error.message : String(error) }
}

function transferableBuffers(result: WorkspaceDocumentResult): ArrayBuffer[] {
  if (!result || typeof result !== "object") return []
  if ("materializedSnapshot" in result) {
    const snapshot = result.materializedSnapshot
    return [...new Set([wholeBuffer(snapshot?.bytes), wholeBuffer(snapshot?.causalEvidence?.bytes)]
      .filter(buffer => buffer !== undefined))]
  }
  if ("incomingCommit" in result || "reclassification" in result) return commitBuffers(result)
  if ("editorUpdate" in result) return (result.editorUpdate.delta?.changes ?? [])
    .map(wholeBuffer).filter(buffer => buffer !== undefined)
  const buffer = wholeBuffer(result instanceof Uint8Array ? result : outputBytes(result))
  return buffer ? [buffer] : []
}

function commitBuffers(commit: Extract<WorkspaceDocumentResult, { incomingCommit: unknown } | { reclassification: unknown }>) {
  if ("reclassification" in commit) {
    const projection = commit.reclassification.projection
    const buffers = projection?.delta?.changes.map(wholeBuffer) ?? []
    return [...new Set(buffers.filter(buffer => buffer !== undefined))]
  }
  if (commit.incomingCommit.phase !== "committed") return []
  const projection = commit.incomingCommit.projection?.editor
  return [...new Set((projection?.delta?.changes.map(wholeBuffer) ?? [])
    .filter(buffer => buffer !== undefined))]
}

function wholeBuffer(bytes?: Uint8Array): ArrayBuffer | undefined {
  if (bytes?.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer
}

function outputBytes(result: object): Uint8Array | undefined {
  if ("retainedDeltaBase" in result) return (result.retainedDeltaBase as { document: Uint8Array } | undefined)?.document
  if ("bytes" in result && result.bytes instanceof Uint8Array) return result.bytes
  if ("rawBytes" in result && result.rawBytes instanceof Uint8Array) return result.rawBytes
  if ("plaintext" in result && result.plaintext instanceof Uint8Array) return result.plaintext
  if ("authorizedDocument" in result && result.authorizedDocument instanceof Uint8Array) return result.authorizedDocument
}
