import { free, hasHeads, load, view, type Doc } from "@automerge/automerge/slim"
import { openWorkspaceControlGraph } from "@meta-uber/mesh-replication/open-workspace-history"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import { initializeAutomerge } from "../crdt"
import { createEntityHistoryProjection } from "../domain/history"
import policyInit, { WasmStateCore } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { workspaceWasm, type WorkspaceWasm } from "./workspaceWorkers"
import { initializePolicyBrowserRuntime } from "../iroh"
import { defaultStorage } from "../storage"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError } from "../workspaceAvailability"
import { attachOwner, loadWorkspaceEngineDocument } from "./workspaceEngineCheckpoint"
import { evaluateWorkspaceCheckpoint } from "./workspaceEnginePolicy"
import { readWorkspaceEngineCheckpoint } from "../storageJournal"
import { withWorkspaceMutation } from "../workspaceMutation"
import { toBase64Url } from "../domain/identityCrypto"
import { inspectWorkspaceFiles, listWorkspaceMirrorAttachments } from "./workspaceAttachments"
import { memberProfileData } from "../domain/avatarData"
import { summarizeWorkspaceDocument } from "./workspaceDocumentSummary"
import { createWorkspaceInStorage, executeStoredWorkspaceCommand, type WorkspaceCommandRequest, type WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import { createWorkspaceEditorSnapshot, createWorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import { diagnoseStartupStep } from "../diagnostics/startupDiagnostics"
import { updateWorkerTelemetryConsent, type WorkerTelemetryConsent } from "../diagnostics/telemetryConfig"
import { inspectWorkspaceDocument, type WorkspaceDocumentJob, type WorkspaceDocumentOperation,
  type WorkspaceDocumentReply, type WorkspaceDocumentResult } from "./workspaceDocumentInspection"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkspaceDocumentJob | WorkerTelemetryConsent | WorkspaceWasm>) => void) | null
  postMessage(response: WorkspaceDocumentReply, transfer?: Transferable[]): void
}

const projectHistory = createEntityHistoryProjection()
let identityRoutes = Promise.resolve()
type EditorRead = Extract<WorkspaceDocumentOperation, { kind: "stored-editor-snapshot" | "stored-editor-update" }>
type AuxiliaryJob = Extract<WorkspaceDocumentOperation, { kind: "workspace-authorization-export" }>

async function runDocumentOperation(request: Exclude<WorkspaceDocumentOperation, AuxiliaryJob | WorkspaceCommandRequest | WorkspaceGenesisRequest |
  { kind: "stored-editor-snapshot" | "stored-editor-update" }>,
  onProgress: (progress: WorkspaceExportProgress) => void):
  Promise<WorkspaceDocumentResult> {
  if (request.kind === "causal-review-dismissal") {
    await initializePolicyBrowserRuntime()
    await defaultStorage.withWorkspaceTransaction(request.workspaceId, tx => tx.setReviewDismissal(request.changeHash, request.dismissed))
    return true
  }
  if (request.kind === "stored-causal-preview") {
    await initializePolicyBrowserRuntime()
    const { projectCausalReview } = await import("./workspaceReviewProjection")
    return { causalReview: projectCausalReview(await defaultStorage.loadCausalEvidence(request.workspaceId)) }
  }
  if (request.kind === "stored-identity-board-plan") {
    await initializePolicyBrowserRuntime()
    const { readIdentityBoardOwnership } = await import("../app/peer/workspaceIdentityBoardPlan")
    return { identityBoardPlan: await readIdentityBoardOwnership(request.profile, request.excludedIds) }
  }
  if (request.kind === "workspace-recovery-admission") {
    await initializePolicyBrowserRuntime()
    const { inspectWorkspaceRecoveryFile } = await import("../recovery/workspaceRecoveryWorkerOperations")
    return inspectWorkspaceRecoveryFile(request)
  }
  if (request.kind === "workspace-bundle-export") {
    const { exportStoredWorkspaceBundles } = await import("../recovery/workspaceBundle")
    return exportStoredWorkspaceBundles(request, onProgress)
  }
  if (request.kind === "workspace-bundle-import") {
    const { importWorkspaceBundle } = await import("../recovery/workspaceBundle")
    return importWorkspaceBundle(request.file)
  }
  if (request.kind === "identity-workspace-routes") {
    const result = identityRoutes.then(async () => {
      await initializePolicyBrowserRuntime()
      const [{ processIdentityWorkspaceRoutes }, { PeerStore }] = await Promise.all([
        import("../app/identity/identityWorkspaceRouteCatalog"), import("../app/peer/peerStore"),
      ])
      const store = request.databaseName === undefined ? undefined : new PeerStore(request.databaseName)
      try { return { identityWorkspaceRoutes: await processIdentityWorkspaceRoutes(request.operation, store) } }
      finally { store?.close() }
    })
    identityRoutes = result.then(() => undefined, () => undefined)
    return result
  }
  if (request.kind === "warm") {
    await Promise.all([initializePolicyBrowserRuntime(), import("../recovery/pendingWorkspaceRecovery"), import("./workspaceEngineJournal")])
    return true
  }
  if (request.kind === "workspace-access") {
    const step = request.diagnostics ? diagnoseStartupStep : async <T>(_name: string, operation: () => T | Promise<T>) => operation()
    const { workspaceId, heads, input } = request
    const detail = { workspaceId, bytes: 0 }
    await step("access-worker-wasm", async () => {
      await initializePolicyBrowserRuntime()
      detail.bytes = (await policyInit()).memory.buffer.byteLength
    }, detail)
    if (input.snapshot.workspaceId !== workspaceId) throw new Error("Workspace access request does not match the saved workspace")
    const graph = await step("access-history-frontiers", () => readStoredControlGraph(workspaceId, heads, input.snapshot), detail)
    return step("access-worker-decide", () => WasmStateCore.decideOpenWorkspaceAccess(input, graph, Date.now()) as string, detail)
  }
  if ("bytes" in request) return inspectWorkspaceDocument(request)
  return readStoredDocument(request)
}

async function readStoredDocument(request: Extract<WorkspaceDocumentOperation,
  { kind: "stored-bytes" | "stored-workspace-access" | "stored-attachments" | "stored-mirror-attachments" |
    "stored-frontier" | "stored-workspace-summary" | "stored-replica-automation-routes" |
    "stored-member-profile" | "item-history" }>):
  Promise<WorkspaceDocumentResult> {
  await initializePolicyBrowserRuntime()
  if (request.kind === "stored-attachments") {
    const workspaceFiles = await inspectWorkspaceFiles(request.workspaceId)
    return workspaceFiles && { workspaceFiles }
  }
  if (request.kind === "stored-workspace-access") {
    const { inspectStoredWorkspaceAccess } = await import("./changeAuthorization")
    const workspaceAccess = await inspectStoredWorkspaceAccess(request.workspaceId, request.profile, request.authorityFingerprint)
    return workspaceAccess && { workspaceAccess }
  }
  const purpose = request.kind === "stored-mirror-attachments" ? "mirror-attachments" :
    request.kind === "stored-workspace-summary" ? "summary" : "editor"
  const saved = await loadWorkspaceEngineDocument(request.workspaceId, purpose)
  if (!saved) return null
  try {
    if (request.kind === "stored-bytes") return saved.bytes
    if (request.kind === "stored-member-profile") return { memberProfileData: memberProfileData(saved.doc, request.personId) }
    if (request.kind === "stored-replica-automation-routes") {
      const { readReplicaAutomationRoutes } = await import("../domain/replicaAutomationRoutes")
      return { replicaAutomationRoutes: readReplicaAutomationRoutes(saved.doc, request.workspaceId) }
    }
    if (request.kind === "stored-workspace-summary") return await inspectStoredWorkspaceSummary(saved, request.classifyDefault)
    if (request.kind === "stored-frontier") return await storedFrontierCovers(saved.doc, request.heads, request.source)
    if (request.kind === "stored-mirror-attachments") return { mirrorAttachments: listWorkspaceMirrorAttachments(saved.doc) }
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

function projectItemHistoryAtHeads(saved: { doc: Doc<WorkspaceDocumentV2>; heads: string[] },
  request: Extract<WorkspaceDocumentOperation, { kind: "item-history" }>) {
  if (saved.doc.id !== request.workspaceId || saved.heads.join() !== request.heads.join()) return null
  return projectHistory(saved.doc, request.entityId)
}

scope.onmessage = ({ data }) => {
  if ("type" in data && data.type === "workspace-wasm") {
    Object.assign(workspaceWasm, data)
    return
  }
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
  if (request.kind === "workspace-authorization-export") {
    await initializePolicyBrowserRuntime()
    return exportStoredWorkspaceProof(request)
  }
  return readOrCommitDocument(id, request)
}

function exportStoredWorkspaceProof({ workspaceId, owner }: Extract<AuxiliaryJob, { kind: "workspace-authorization-export" }>) {
  return withWorkspaceMutation(workspaceId, async () => {
    const saved = await readWorkspaceEngineCheckpoint(workspaceId)
    if (!saved) throw new Error("Workspace authorization export requires an engine checkpoint")
    const { editorDocument, editorProofs } = evaluateWorkspaceCheckpoint(saved.configuration, null, saved.bytes, { type: "inspectEditorEvidence" })
    if (!editorDocument || !editorProofs) throw new Error("Workspace policy did not provide editable evidence")
    const document = Uint8Array.from(editorDocument)
    const doc = load<WorkspaceDocumentV2>(document)
    try {
      if (doc.id !== workspaceId) throw new Error("Workspace authorization scope changed")
      const { localWorkspaceAdmissionAuthority } = await import("./changeAuthorization")
      const { authority } = await localWorkspaceAdmissionAuthority(doc)
      if (authority.currentOwner.personId !== owner.personId || authority.currentOwner.publicKey !== owner.publicKey) {
        throw new Error("Workspace owner changed before authorization export")
      }
      const records = editorProofs.map(proof => attachOwner(proof, authority.currentOwner))
      const authorizationBundle: unknown = WasmStateCore.authorizationExport(document, { version: 1, authority, records })
      return { authorizationExport: { workspaceId, document: toBase64Url(document), authorizationBundle } }
    } finally { free(doc) }
  })
}

async function readOrCommitDocument(id: number, request: Exclude<WorkspaceDocumentOperation, AuxiliaryJob>): Promise<WorkspaceDocumentResult> {
  if (request.kind === "workspace-genesis") {
    await initializePolicyBrowserRuntime()
    return { editorSnapshot: await createWorkspaceInStorage(request) }
  }
  if (request.kind === "stored-workspace-command") {
    await initializePolicyBrowserRuntime()
    return { editorUpdate: await executeStoredWorkspaceCommand(request) }
  }
  if (isEditorRead(request)) return readEditor(request)
  return runDocumentOperation(request, progress => scope.postMessage({ id, progress }))
}

function isEditorRead(request: WorkspaceDocumentOperation): request is EditorRead {
  return request.kind === "stored-editor-snapshot" || request.kind === "stored-editor-update"
}

function readEditor(request: EditorRead) {
  if (request.kind === "stored-editor-update") {
    return withSavedEditor(request.workspaceId, (doc, revision) => ({
      editorUpdate: createWorkspaceEditorUpdate(doc, revision, request.heads),
    }))
  }
  return withSavedEditor(request.workspaceId, (doc, revision) => ({ editorSnapshot: createWorkspaceEditorSnapshot(doc, revision) }))
}

async function readStoredControlGraph(workspaceId: string, heads: string[], snapshot: Record<string, unknown>) {
  const controls = [snapshot.ownershipTransfers, snapshot.successionClaims, snapshot.revocations, snapshot.deviceRevocations, snapshot.departures]
  if (controls.every(records => records == null || Array.isArray(records) && records.length === 0)) return {}
  const saved = await loadWorkspaceEngineDocument(workspaceId)
  const unavailable = () => new Error("The requested workspace history is unavailable for access validation. Reload or retry.")
  if (!saved) throw unavailable()
  try {
    if (saved.doc.id !== workspaceId || !heads.length) throw unavailable()
    if (saved.heads.join() === heads.join()) return openWorkspaceControlGraph(saved.doc, snapshot)
    // The loaded projection has its own backend. The SDK scopes the graph to this view's ancestors.
    if (!hasHeads(saved.doc, heads)) throw unavailable()
    return openWorkspaceControlGraph(view(saved.doc, heads), snapshot)
  } finally { free(saved.doc) }
}

async function withSavedEditor<T extends WorkspaceDocumentResult>(workspaceId: string,
  read: (doc: Doc<WorkspaceDocumentV2>, revision: string) => T) {
  const saved = await loadWorkspaceEngineDocument(workspaceId)
  if (!saved) return null
  try { return read(saved.doc, saved.revision) }
  finally { free(saved.doc) }
}

function operationError(id: number, error: unknown): WorkspaceDocumentReply {
  if (error instanceof WorkspaceBoundaryPendingError) return { id, error: error.message, boundaryPending: true }
  if (error instanceof WorkspaceDocumentRejectedError) return { id, error: error.message, rejectedDocument: error.diagnostic }
  return { id, error: error instanceof Error ? error.message : String(error) }
}

function transferableBuffers(result: WorkspaceDocumentResult): ArrayBuffer[] {
  if (!result || typeof result !== "object") return []
  const buffer = wholeBuffer(result instanceof Uint8Array ? result : outputBytes(result))
  return buffer ? [buffer] : []
}

function wholeBuffer(bytes?: Uint8Array): ArrayBuffer | undefined {
  if (bytes?.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer
}

function outputBytes(result: object): Uint8Array | undefined {
  if ("bytes" in result && result.bytes instanceof Uint8Array) return result.bytes
  if ("rawBytes" in result && result.rawBytes instanceof Uint8Array) return result.rawBytes
  if ("plaintext" in result && result.plaintext instanceof Uint8Array) return result.plaintext
  if ("authorizedDocument" in result && result.authorizedDocument instanceof Uint8Array) return result.authorizedDocument
}
