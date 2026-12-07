import { free, hasHeads } from "@automerge/automerge/slim"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import { initializeAutomerge } from "../crdt"
import { createEntityHistoryProjection } from "../domain/history"
import { initializePolicyBrowserRuntime } from "../iroh"
import { defaultStorage } from "../storage"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import { readStoredAdmittedWorkspaceBytes, readStoredWorkspaceBytes } from "./historyCheckpointVerification"
import { listWorkspaceAttachments } from "./workspaceAttachments"
import { inspectWorkspaceDocument, inspectWorkspaceSnapshotAccess, type WorkspaceDocumentJob, type WorkspaceDocumentOperation,
  type WorkspaceDocumentReply, type WorkspaceDocumentResult } from "./workspaceDocumentInspection"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkspaceDocumentJob>) => void) | null
  postMessage(response: WorkspaceDocumentReply, transfer?: Transferable[]): void
}

const projectHistory = createEntityHistoryProjection()

async function runDocumentOperation(request: WorkspaceDocumentOperation, onProgress: (progress: WorkspaceExportProgress) => void):
  Promise<WorkspaceDocumentResult> {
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
  if (request.kind === "snapshot-access") {
    await initializePolicyBrowserRuntime()
    const { workspaceRole } = await import("./changeAuthorization")
    return inspectWorkspaceSnapshotAccess(request.bytes, doc => workspaceRole(doc, request.profile))
  }
  if ("bytes" in request || "evidence" in request || request.kind === "replica-fingerprint" || request.kind === "replica-decode") {
    return inspectWorkspaceDocument(request)
  }
  return readStoredDocument(request)
}

async function readStoredDocument(request: Extract<WorkspaceDocumentOperation,
  { kind: "stored-bytes" | "stored-admitted-bytes" | "stored-owner" | "stored-role" | "stored-attachments" | "stored-frontier" | "item-history" }>):
  Promise<WorkspaceDocumentResult> {
  await initializePolicyBrowserRuntime()
  if (request.kind === "stored-bytes") return readStoredWorkspaceBytes(request.workspaceId)
  if (request.kind === "stored-admitted-bytes") return readStoredAdmittedWorkspaceBytes(request.workspaceId)
  if (request.kind === "stored-owner") return await defaultStorage.readWorkspaceOwner(request.workspaceId) ?? null
  const saved = await defaultStorage.loadWorkspaceDoc(request.workspaceId)
  if (!saved) return null
  try {
    if (request.kind === "stored-frontier") return hasHeads(saved.doc, [...request.heads])
    if (request.kind === "stored-attachments") return listWorkspaceAttachments(saved.doc)
    if (request.kind === "stored-role") {
      const { workspaceRole } = await import("./changeAuthorization")
      return await workspaceRole(saved.doc, request.profile)
    }
    if (saved.doc.id !== request.workspaceId || saved.heads.join() !== request.heads.join()) return null
    return projectHistory(saved.doc, request.entityId)
  } finally { free(saved.doc) }
}

scope.onmessage = ({ data: { id, request } }) => {
  void initializeAutomerge().then(async () => {
    try {
      const result = await runDocumentOperation(request, progress => scope.postMessage({ id, progress }))
      const bytes = result instanceof Uint8Array ? result : result && typeof result === "object" ? outputBytes(result) : undefined
      const buffer = bytes?.buffer
      if (buffer instanceof ArrayBuffer && bytes?.byteLength === buffer.byteLength) scope.postMessage({ id, result }, [buffer])
      else scope.postMessage({ id, result })
    }
    catch (error) {
      scope.postMessage(error instanceof WorkspaceBoundaryPendingError ? { id, error: error.message, boundaryPending: true }
        : { id, error: error instanceof Error ? error.message : String(error) })
    }
  }, error => scope.postMessage({ id, error: String(error), fatal: true }))
}

function outputBytes(result: object): Uint8Array | undefined {
  if ("bytes" in result && result.bytes instanceof Uint8Array) return result.bytes
  if ("plaintext" in result && result.plaintext instanceof Uint8Array) return result.plaintext
  if ("authorizedDocument" in result && result.authorizedDocument instanceof Uint8Array) return result.authorizedDocument
}
