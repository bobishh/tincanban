import type { HistoryEntry } from "../domain/historyTypes"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { Doc } from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceRole } from "../domain/permissions"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import type { WorkspaceAdmissionSource } from "../product-replica"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import type { WorkspaceExportProgress, WorkspaceExportSummary } from "../domain/workspaceBundle"
import type { WorkspaceRecoveryRequest } from "./workspaceRecoveryWorkerOperations"
import type { WorkspaceDocumentInspection, WorkspaceDocumentInspectionResults,
  WorkspaceDocumentJob, WorkspaceDocumentOperation, WorkspaceDocumentReply, WorkspaceDocumentResult,
  WorkspaceSnapshotAccess } from "./workspaceDocumentInspection"

type Job = { resolve(result: WorkspaceDocumentResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>;
  onProgress?: (progress: WorkspaceExportProgress) => void }
const pending = new Map<number, Job>()
let worker: Worker | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let nextId = 0

function retire(target: Worker, error?: Error): void {
  if (worker !== target) return
  clearTimeout(idleTimer)
  target.terminate()
  worker = undefined
  for (const job of pending.values()) {
    clearTimeout(job.timer)
    job.reject(error ?? new Error("Workspace document worker stopped"))
  }
  pending.clear()
}

function documentWorker() {
  if (worker) return worker
  const target = new Worker(new URL("./workspaceDocumentWorker.ts", import.meta.url), { type: "module", name: "workspace-document" })
  worker = target
  target.onmessage = ({ data }: MessageEvent<WorkspaceDocumentReply>) => {
    if (worker !== target) return
    const job = pending.get(data.id)
    if (!job) return
    if ("progress" in data) { job.onProgress?.(data.progress); return }
    if ("error" in data && data.fatal) { retire(target, new Error(data.error)); return }
    pending.delete(data.id)
    clearTimeout(job.timer)
    if ("error" in data) job.reject(data.boundaryPending ? new WorkspaceBoundaryPendingError() : new Error(data.error))
    else job.resolve(data.result)
    if (pending.size === 0) idleTimer = setTimeout(() => retire(target), 30_000)
  }
  target.onerror = event => {
    event.preventDefault()
    retire(target, new Error(event.message || "Workspace document inspection failed"))
  }
  target.onmessageerror = () => retire(target, new Error("Workspace document result could not be decoded"))
  return target
}

export async function inspectDocument<Request extends WorkspaceDocumentInspection>(request: Request):
  Promise<WorkspaceDocumentInspectionResults[Request["kind"]]> {
  if (typeof window === "undefined") {
    const { inspectWorkspaceDocument } = await import("./workspaceDocumentInspection")
    return inspectWorkspaceDocument(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
  }
  return runDocumentJob(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
}

export async function readWorkspaceBytesInWorker(workspaceId: string, source: "raw" | "admitted" = "raw") {
  const result = await runDocumentJob({ kind: source === "admitted" ? "stored-admitted-bytes" : "stored-bytes", workspaceId })
  if (result === null || result instanceof Uint8Array) return result
  throw new Error("Workspace snapshot worker returned an unexpected result")
}

export async function readStoredWorkspaceOwner(workspaceId: string): Promise<string | undefined> {
  const result = await runDocumentJob({ kind: "stored-owner", workspaceId })
  return typeof result === "string" ? result : undefined
}

export async function readStoredWorkspaceRole(workspaceId: string, { identity, device, certificate }: LocalProfile): Promise<WorkspaceRole | null> {
  const result = await runDocumentJob({ kind: "stored-role", workspaceId, profile: { identity, device, certificate } })
  if (result === null || result === "owner" || result === "editor" || result === "visitor" || result === "automation") return result
  throw new Error("Workspace role worker returned an unexpected result")
}

export async function coversStoredWorkspaceFrontier(workspaceId: string, heads: readonly string[]) {
  return await runDocumentJob({ kind: "stored-frontier", workspaceId, heads }) === true
}

export async function readStoredItemHistory(workspaceId: string, entityId: string, heads: string[]): Promise<HistoryEntry[] | null> {
  const result = await runDocumentJob({ kind: "item-history", workspaceId, entityId, heads })
  return Array.isArray(result) ? result as HistoryEntry[] : null
}

export async function readStoredWorkspaceAttachments(workspaceId: string): Promise<BlobDescriptor[] | null> {
  const result = await runDocumentJob({ kind: "stored-attachments", workspaceId })
  return Array.isArray(result) ? result as BlobDescriptor[] : null
}

export async function readSnapshotAccess(bytes: Uint8Array, { identity, device, certificate }: LocalProfile,
  decideHeadlessRole: (doc: Doc<WorkspaceDocumentV2>) => Promise<WorkspaceRole>): Promise<WorkspaceSnapshotAccess> {
  if (typeof window === "undefined") {
    const { inspectWorkspaceSnapshotAccess } = await import("./workspaceDocumentInspection")
    return inspectWorkspaceSnapshotAccess(bytes, decideHeadlessRole)
  }
  const result = await runDocumentJob({ kind: "snapshot-access", bytes, profile: { identity, device, certificate } })
  if (!result || typeof result !== "object" || !("role" in result)) throw new Error("Workspace access worker returned an unexpected result")
  return result
}

export async function runBasisAdmissionInWorker(source: Omit<WorkspaceAdmissionSource, "receivedBasis">,
  coordinates: WorkerHistoryBasis, mode: "admission" | "import") {
  const result = await runDocumentJob({ kind: "basis-admission", source, coordinates, mode })
  if (!result || typeof result !== "object" || !("authorizedDocument" in result)) {
    throw new Error("Workspace admission worker returned an unexpected result")
  }
  return result
}

export async function exportWorkspaceBundleInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "single", workspaceId })
  if (result && typeof result === "object" && "bytes" in result && "missingAttachmentCount" in result && "title" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function exportAllWorkspaceBundlesInWorker(available: readonly WorkspaceExportSummary[],
  archived: readonly WorkspaceExportSummary[], onProgress?: (progress: WorkspaceExportProgress) => void) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "all", available, archived }, onProgress)
  if (result && typeof result === "object" && "workspaceCount" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function importWorkspaceBundleInWorker(file: File) {
  const result = await runDocumentJob({ kind: "workspace-bundle-import", file })
  if (result && typeof result === "object" && "importedDocument" in result) return result
  throw new Error("Workspace import worker returned an unexpected result")
}

export async function verifyWorkspaceRecoveryInWorker(request: WorkspaceRecoveryRequest) {
  if (typeof window === "undefined") {
    const { inspectWorkspaceRecoveryFile } = await import("./workspaceRecoveryWorkerOperations")
    return inspectWorkspaceRecoveryFile(request)
  }
  const result = await runDocumentJob(request)
  if (result && typeof result === "object" && ("preview" in result || "restoration" in result)) return result
  throw new Error("Workspace recovery worker returned an unexpected result")
}

function runDocumentJob(request: WorkspaceDocumentOperation, onProgress?: (progress: WorkspaceExportProgress) => void) {
  const target = documentWorker()
  clearTimeout(idleTimer)
  return new Promise<WorkspaceDocumentResult>((resolve, reject) => {
    const id = ++nextId
    const timeout = request.kind === "workspace-bundle-export" || request.kind === "workspace-bundle-import" ||
      request.kind === "workspace-recovery-admission" ? 300_000 : 60_000
    const timer = setTimeout(() => retire(target, new Error("Workspace document operation timed out")), timeout)
    pending.set(id, { resolve, reject, timer, onProgress })
    const job: WorkspaceDocumentJob = { id, request }
    try { target.postMessage(job) }
    catch (error) { retire(target, new Error(String(error))) }
  })
}
