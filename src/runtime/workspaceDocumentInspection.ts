import type { WorkspaceRecoveryRequest, inspectWorkspaceRecoveryFile } from "../recovery/workspaceRecoveryWorkerOperations"
import { free, getHeads, hasHeads, load, type Doc } from "@automerge/automerge/slim"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { LocalProfile } from "../domain/identity"
import type { HistoryEntry } from "../domain/historyTypes"
import { isItem, validateEntity, type Item, type WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceRole } from "../domain/permissions"
import { listWorkspaceMirrorAttachments, type WorkspaceMirrorAttachments } from "./workspaceAttachments"
import type { projectCausalReview } from "./workspaceReviewProjection"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import type { WorkspaceBundleExportRequest, exportStoredWorkspaceBundles, importWorkspaceBundle } from "../recovery/workspaceBundle"
import type { WorkspaceDocumentSummary } from "./workspaceDocumentSummary"
import type { IdentityLocalBoardChoicePlan } from "../domain/localBoardOwnership"
import type { ReplicaAutomationRoute } from "../domain/replicaAutomationRoutes"
import type { WorkspaceDocumentDiagnostic } from "../workspaceAvailability"
import type { WorkspaceCommandRequest, WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import type { WorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import type { WorkspaceEditorSnapshot } from "../workspaceEditorDocument"
import type { RouteOperation, RouteResult } from "../app/identity/identityWorkspaceRouteWorkerContract"
import type { WorkspaceAuthority } from "@meta-uber/mesh-workspace"

export type WorkspaceDocumentInspection =
  | { kind: "metadata"; bytes: Uint8Array }
  | { kind: "frontier-in-document"; bytes: Uint8Array; candidateBytes: Uint8Array }
  | { kind: "archived-item"; bytes: Uint8Array; workspaceId: string; entityId: string }
  | { kind: "mirror-attachments"; bytes: Uint8Array; workspaceId: string }
export type WorkspaceDocumentInspectionResults = {
  metadata: { id: string; ownerPersonId: string; title: string; archivedAt: string | null; heads: string[] }
  "frontier-in-document": boolean
  "archived-item": Item
  "mirror-attachments": WorkspaceMirrorAttachments
}

export type WorkspaceDocumentInspectionResult = WorkspaceDocumentInspectionResults[WorkspaceDocumentInspection["kind"]]
export type WorkspaceAccessInput = Record<string, unknown> & { snapshot: Record<string, unknown> }
export type WorkspaceDocumentOperation = WorkspaceDocumentInspection
  | WorkspaceCommandRequest
  | WorkspaceGenesisRequest
  | WorkspaceBundleExportRequest
  | WorkspaceRecoveryRequest
  | { kind: "workspace-authorization-export"; workspaceId: string; owner: Pick<WorkspaceAuthority, "personId" | "publicKey"> }
  | { kind: "causal-review-dismissal"; workspaceId: string; changeHash: string; dismissed: boolean }
  | { kind: "stored-causal-preview"; workspaceId: string }
  | { kind: "stored-editor-snapshot"; workspaceId: string }
  | { kind: "stored-editor-update"; workspaceId: string; heads: string[] }
  | { kind: "stored-identity-board-plan"; profile: Pick<LocalProfile, "identity" | "device" | "certificate">; excludedIds: string[] }
  | { kind: "workspace-bundle-import"; file: File }
  | { kind: "stored-bytes"; workspaceId: string }
  | { kind: "stored-member-profile"; workspaceId: string; personId: string }
  | { kind: "stored-workspace-summary"; workspaceId: string; classifyDefault?: boolean }
  | { kind: "stored-replica-automation-routes"; workspaceId: string }
  | { kind: "stored-workspace-access"; workspaceId: string; profile: Pick<LocalProfile, "identity" | "device" | "certificate">;
    authorityFingerprint?: string }
  | { kind: "stored-attachments"; workspaceId: string }
  | { kind: "stored-mirror-attachments"; workspaceId: string }
  | { kind: "stored-frontier"; workspaceId: string; heads: readonly string[]; source?: readonly string[] }
  | { kind: "item-history"; workspaceId: string; entityId: string; heads: string[] }
  | { kind: "workspace-access"; workspaceId: string; heads: string[]; input: WorkspaceAccessInput; diagnostics: boolean }
  | { kind: "identity-workspace-routes"; operation: RouteOperation; databaseName?: string }
  | { kind: "warm" }
export type WorkspaceDocumentResult = WorkspaceDocumentInspectionResult |
  Uint8Array | string | boolean | HistoryEntry[] | null
  | Awaited<ReturnType<typeof exportStoredWorkspaceBundles>> | Awaited<ReturnType<typeof importWorkspaceBundle>>
  | Awaited<ReturnType<typeof inspectWorkspaceRecoveryFile>>
  | WorkspaceDocumentSummary
  | { workspaceAccess: { role: WorkspaceRole; ownerPersonId: string; heads: string[] } }
  | { memberProfileData: string | null }
  | { identityBoardPlan: IdentityLocalBoardChoicePlan }
  | { identityWorkspaceRoutes: RouteResult }
  | { replicaAutomationRoutes: ReplicaAutomationRoute[] }
  | { causalReview: ReturnType<typeof projectCausalReview> }
  | { editorUpdate: WorkspaceEditorUpdate }
  | { editorSnapshot: WorkspaceEditorSnapshot }
  | { authorizationExport: { workspaceId: string; document: string; authorizationBundle: unknown } }
  | { mirrorAttachments: WorkspaceMirrorAttachments }
  | { workspaceFiles: { heads: string[]; files: BlobDescriptor[] } }
export type WorkspaceDocumentJob = { id: number; request: WorkspaceDocumentOperation; telemetryEnabled: boolean }
export type WorkspaceDocumentReply = { id: number; result: WorkspaceDocumentResult }
  | { id: number; progress: WorkspaceExportProgress }
  | { id: number; error: string; fatal?: true; boundaryPending?: true; rejectedDocument?: WorkspaceDocumentDiagnostic }

export async function inspectWorkspaceDocument(request: WorkspaceDocumentInspection): Promise<WorkspaceDocumentInspectionResult> {
  const doc = load<WorkspaceDocumentV2>(request.bytes)
  try {
    switch (request.kind) {
      case "frontier-in-document": {
        const candidate = load<WorkspaceDocumentV2>(request.candidateBytes)
        try { return hasHeads(doc, getHeads(candidate)) }
        finally { free(candidate) }
      }
      case "metadata": return { id: doc.id, ownerPersonId: doc.ownerPersonId, title: doc.title,
        archivedAt: doc.archivedAt ?? null, heads: getHeads(doc).sort() }
      case "archived-item": return readArchivedItem(doc, request)
      case "mirror-attachments":
        if (doc.id !== request.workspaceId) throw new Error("Workspace attachment source belongs to another workspace")
        return listWorkspaceMirrorAttachments(doc)
    }
  } finally { free(doc) }
}

function readArchivedItem(doc: Doc<WorkspaceDocumentV2>, { workspaceId, entityId }:
  Extract<WorkspaceDocumentInspection, { kind: "archived-item" }>): Item {
  if (doc.id !== workspaceId) throw new Error("Archived item source belongs to another workspace")
  const parsed = validateEntity(doc.entities[entityId])
  if (!parsed.ok || !isItem(parsed.value) || parsed.value.id !== entityId) {
    throw new Error("Selected archived version has no valid item")
  }
  return structuredClone(parsed.value)
}
