import { workspaceWorkers } from "./workspaceWorkers"
import type { WorkspaceRecoveryRequest } from "../recovery/workspaceRecoveryWorkerOperations"
import type { RouteOperation, RouteResults } from "../app/identity/identityWorkspaceRouteWorkerContract"
import type { HistoryEntry } from "../domain/historyTypes"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceRole } from "../domain/permissions"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError, WorkspaceUnavailableError } from "../workspaceAvailability"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import type { WorkspaceCommandInput, WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import { withWorkspaceCommitGuard } from "./workspaceCommitGuard"
import { telemetryConfig, watchWorkerTelemetryConsent } from "../diagnostics/telemetryConfig"
import type { WorkspaceAccessInput, WorkspaceDocumentInspection, WorkspaceDocumentInspectionResults,
  WorkspaceDocumentJob, WorkspaceDocumentOperation, WorkspaceDocumentReply, WorkspaceDocumentResult } from "./workspaceDocumentInspection"

type Job = { resolve(result: WorkspaceDocumentResult): void; reject(error: Error): void; cleanup(): void;
  onProgress?: (progress: WorkspaceExportProgress) => void }
const pending = new Map<number, Job>()
let worker: Worker | undefined
let unwatchTelemetry: (() => void) | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let nextId = 0
let selectedWorkspace: (() => string) | undefined
// Only a routing hint. The worker verifies every reuse against its current storage basis.

export function keepWorkspaceDocumentWorkerReady(readWorkspaceId: () => string) {
  selectedWorkspace = readWorkspaceId
  return () => {
    if (selectedWorkspace !== readWorkspaceId) return
    selectedWorkspace = undefined
    if (worker) scheduleIdleRelease(worker)
  }
}

function scheduleIdleRelease(target: Worker) {
  clearTimeout(idleTimer)
  if (pending.size || selectedWorkspace?.()) return
  idleTimer = setTimeout(() => {
    if (!pending.size && !selectedWorkspace?.()) retire(target)
  }, 30_000)
}

function retire(target: Worker, error?: Error): void {
  if (worker !== target) return
  clearTimeout(idleTimer)
  target.terminate()
  unwatchTelemetry?.()
  unwatchTelemetry = undefined
  worker = undefined
  for (const job of pending.values()) {
    job.cleanup()
    job.reject(error ?? new Error("Workspace document worker stopped"))
  }
  pending.clear()
}

function documentWorker() {
  if (worker) return worker
  const target = workspaceWorkers.document()
  worker = target
  unwatchTelemetry = watchWorkerTelemetryConsent(target)
  target.onmessage = ({ data }: MessageEvent<WorkspaceDocumentReply>) => {
    if (worker !== target) return
    const job = pending.get(data.id)
    if (!job) return
    if ("progress" in data) { job.onProgress?.(data.progress); return }
    if ("error" in data && data.fatal) { retire(target, new Error(data.error)); return }
    pending.delete(data.id)
    job.cleanup()
    if ("error" in data) job.reject(documentJobError(data))
    else job.resolve(data.result)
    if (pending.size === 0) scheduleIdleRelease(target)
  }
  target.onerror = event => {
    event.preventDefault()
    retire(target, new Error(event.message || "Workspace document inspection failed"))
  }
  target.onmessageerror = () => retire(target, new Error("Workspace document result could not be decoded"))
  return target
}

function documentJobError(data: Extract<WorkspaceDocumentReply, { error: string }>): Error {
  if (data.rejectedDocument) return new WorkspaceDocumentRejectedError(data.rejectedDocument)
  if (data.boundaryPending) return new WorkspaceBoundaryPendingError()
  return new Error(data.error)
}

export async function inspectDocument<Request extends WorkspaceDocumentInspection>(request: Request):
  Promise<WorkspaceDocumentInspectionResults[Request["kind"]]> {
  if (typeof window === "undefined") {
    const { inspectWorkspaceDocument } = await import("./workspaceDocumentInspection")
    return inspectWorkspaceDocument(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
  }
  return runDocumentJob(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
}

export async function readWorkspaceBytesInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-bytes", workspaceId })
  if (result === null || result instanceof Uint8Array) return result
  throw new Error("Workspace snapshot worker returned an unexpected result")
}

export async function executeWorkspaceCommandInWorker(request: WorkspaceCommandInput,
  ensureCurrent: (writing: boolean) => Promise<string[] | null>) {
  const result = await withWorkspaceCommitGuard(ensureCurrent, port =>
    runDocumentJob({ ...request, kind: "stored-workspace-command", guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "editorUpdate" in result) return result.editorUpdate
  throw new Error("Workspace command worker returned an unexpected result")
}

export async function createWorkspaceInWorker(request: Omit<WorkspaceGenesisRequest, "kind" | "guard">,
  ensureCurrent: (writing: boolean) => void) {
  const result = await withWorkspaceCommitGuard(async writing => { ensureCurrent(writing); return null },
    port => runDocumentJob({ ...request, kind: "workspace-genesis", guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "editorSnapshot" in result) return result.editorSnapshot
  throw new Error("Workspace genesis worker returned an unexpected result")
}

export async function readWorkspaceEditorUpdateInWorker(workspaceId: string, heads: string[]) {
  const result = await runDocumentJob({ kind: "stored-editor-update", workspaceId, heads })
  if (result && typeof result === "object" && "editorUpdate" in result) return result.editorUpdate
  if (result === null) return null
  throw new Error("Workspace editor update worker returned an unexpected result")
}

export async function readWorkspaceEditorSnapshotInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-editor-snapshot", workspaceId })
  if (result && typeof result === "object" && "editorSnapshot" in result) return result.editorSnapshot
  if (result === null) return null
  throw new Error("Workspace editor snapshot worker returned an unexpected result")
}

export async function readStoredMemberProfileData(workspaceId: string, personId: string): Promise<string | null> {
  const result = await runDocumentJob({ kind: "stored-member-profile", workspaceId, personId })
  if (result === null) throw new WorkspaceUnavailableError()
  if (result && typeof result === "object" && "memberProfileData" in result) return result.memberProfileData
  throw new Error("Member profile worker returned an unexpected result")
}

export async function readStoredWorkspaceSummary(workspaceId: string, classifyDefault?: boolean) {
  const result = await runDocumentJob({ kind: "stored-workspace-summary", workspaceId, classifyDefault })
  if (result === null || typeof result === "object" && result && "boardId" in result) return result
  throw new Error("Workspace summary worker returned an unexpected result")
}

export async function readStoredReplicaAutomationRoutes(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-replica-automation-routes", workspaceId })
  if (result && typeof result === "object" && "replicaAutomationRoutes" in result) return result.replicaAutomationRoutes
  throw new Error("Current workspace changed during Worker discovery")
}

export async function readIdentityBoardPlanInWorker(profile: Pick<LocalProfile, "identity" | "device" | "certificate">, excludedIds: string[]) {
  const result = await runDocumentJob({ kind: "stored-identity-board-plan", profile, excludedIds })
  if (result && typeof result === "object" && "identityBoardPlan" in result) return result.identityBoardPlan
  throw new Error("Identity board worker returned an unexpected result")
}

export async function setCausalReviewDismissalInWorker(workspaceId: string, changeHash: string, dismissed: boolean) {
  const result = await runDocumentJob({ kind: "causal-review-dismissal", workspaceId, changeHash, dismissed })
  if (result !== true) throw new Error("Workspace review worker did not confirm the change")
}

export async function readCausalReviewInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-causal-preview", workspaceId })
  if (result && typeof result === "object" && "causalReview" in result) return result.causalReview
  throw new Error("Workspace review worker returned an unexpected result")
}

export async function readStoredWorkspaceAccess(workspaceId: string, { identity, device, certificate }: LocalProfile, authorityFingerprint?: string) {
  const result = await runDocumentJob({ kind: "stored-workspace-access", workspaceId, profile: { identity, device, certificate }, authorityFingerprint })
  if (result === null) return null
  if (result && typeof result === "object" && "workspaceAccess" in result) return result.workspaceAccess
  throw new Error("Workspace access worker returned an unexpected result")
}

export async function readStoredWorkspaceRole(workspaceId: string, profile: LocalProfile, authorityFingerprint?: string): Promise<WorkspaceRole | null> {
  return (await readStoredWorkspaceAccess(workspaceId, profile, authorityFingerprint))?.role ?? null
}

export async function coversStoredWorkspaceFrontier(workspaceId: string, heads: readonly string[], source?: readonly string[]) {
  return await runDocumentJob({ kind: "stored-frontier", workspaceId, heads, source }) === true
}

export async function readStoredItemHistory(workspaceId: string, entityId: string, heads: string[]): Promise<HistoryEntry[] | null> {
  const result = await runDocumentJob({ kind: "item-history", workspaceId, entityId, heads })
  return Array.isArray(result) ? result as HistoryEntry[] : null
}

export async function readStoredWorkspaceFiles(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-attachments", workspaceId })
  return result && typeof result === "object" && "workspaceFiles" in result ? result.workspaceFiles : null
}

export async function readStoredWorkspaceAttachments(workspaceId: string) {
  return (await readStoredWorkspaceFiles(workspaceId))?.files ?? null
}

export async function readStoredWorkspaceMirrorAttachments(workspaceId: string) {
  if (typeof window === "undefined") {
    const { loadWorkspaceEngineDocument } = await import("./workspaceEngineCheckpoint")
    const saved = await loadWorkspaceEngineDocument(workspaceId, "mirror-attachments")
    if (!saved) return null
    try { return (await import("./workspaceAttachments")).listWorkspaceMirrorAttachments(saved.doc) }
    finally { (await import("@automerge/automerge/slim")).free(saved.doc) }
  }
  const result = await runDocumentJob({ kind: "stored-mirror-attachments", workspaceId })
  return result && typeof result === "object" && "mirrorAttachments" in result ? result.mirrorAttachments : null
}

export async function runWorkspaceIdentityRoutes<Request extends RouteOperation>(operation: Request, databaseName?: string): Promise<RouteResults[Request["kind"]]> {
  const result = await runDocumentJob({ kind: "identity-workspace-routes", operation, databaseName })
  if (result && typeof result === "object" && "identityWorkspaceRoutes" in result) {
    return result.identityWorkspaceRoutes as RouteResults[Request["kind"]]
  }
  throw new Error("Workspace document worker returned an unexpected Identity route result")
}

export async function warmWorkspaceDocumentWorker() {
  const result = await runDocumentJob({ kind: "warm" })
  if (result !== true) throw new Error("Workspace document worker did not initialize")
}

export async function decideWorkspaceAccess(workspaceId: string, heads: string[], input: WorkspaceAccessInput,
  diagnostics = false): Promise<WorkspaceRole> {
  const result = await runDocumentJob({ kind: "workspace-access", workspaceId, heads, input, diagnostics })
  if (result === "owner" || result === "editor" || result === "visitor" || result === "automation") return result
  throw new Error("Workspace access worker returned an unexpected role")
}

export async function exportWorkspaceBundleInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "single", workspaceId })
  if (result && typeof result === "object" && "bytes" in result && "missingAttachmentCount" in result && "title" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function exportAllWorkspaceBundlesInWorker(personId: string, onProgress?: (progress: WorkspaceExportProgress) => void) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "all", personId }, onProgress)
  if (result && typeof result === "object" && "workspaceCount" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function importWorkspaceBundleInWorker(file: File) {
  const result = await runDocumentJob({ kind: "workspace-bundle-import", file })
  if (result && typeof result === "object" && "importedDocument" in result) return result
  throw new Error("Workspace import worker returned an unexpected result")
}

export async function verifyWorkspaceRecoveryInWorker(request: WorkspaceRecoveryRequest) {
  const result = await runDocumentJob(request)
  if (result && typeof result === "object" && ("preview" in result || "restoration" in result)) return result
  throw new Error("Workspace recovery worker returned an unexpected result")
}

type DocumentJobLifetime = { signal?: AbortSignal; timeout: number; activity?: MessagePort }

export async function exportWorkspaceProof(workspaceId: string, { personId, publicKey }: LocalProfile["identity"]) {
  const result = await runDocumentJob({ kind: "workspace-authorization-export", workspaceId, owner: { personId, publicKey } })
  if (!result || typeof result !== "object" || !("authorizationExport" in result)) throw new Error("Workspace authorization export failed")
  return result.authorizationExport
}

export function runDocumentJob(request: WorkspaceDocumentOperation, onProgress?: (progress: WorkspaceExportProgress) => void,
  transfer?: Transferable[], lifetime?: DocumentJobLifetime) {
  lifetime?.signal?.throwIfAborted()
  const target = documentWorker()
  clearTimeout(idleTimer)
  return new Promise<WorkspaceDocumentResult>((resolve, reject) => {
    const id = ++nextId
    const timeout = request.kind === "workspace-bundle-export" || request.kind === "workspace-bundle-import" ||
      request.kind === "workspace-recovery-admission" ? 300_000 : 60_000
    let timer: ReturnType<typeof setTimeout>
    const cleanup = () => {
      clearTimeout(timer)
      lifetime?.signal?.removeEventListener("abort", cancel)
      lifetime?.activity?.removeEventListener("message", renew)
    }
    const fail = (error: unknown) => {
      pending.delete(id)
      cleanup()
      reject(error)
      scheduleIdleRelease(target)
    }
    const cancel = () => fail(lifetime?.signal?.reason ?? new Error("Workspace document operation stopped"))
    const renew = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const error = new Error(`Workspace document operation timed out (${request.kind})`)
        if (lifetime) fail(error)
        else retire(target, error)
      }, lifetime?.timeout ?? timeout)
    }
    renew()
    lifetime?.signal?.addEventListener("abort", cancel, { once: true })
    lifetime?.activity?.addEventListener("message", renew)
    pending.set(id, { resolve, reject, cleanup, onProgress })
    const job: WorkspaceDocumentJob = { id, request, telemetryEnabled: telemetryConfig().enabled }
    try { target.postMessage(job, transfer ?? []) }
    catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
  })
}
