import { clone, free, getHeads, getMissingDeps, hasHeads, load, save, view, type Doc } from "@automerge/automerge/slim"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { materializeRawEvidence } from "../causalEvidence"
import { fromBase64Url, type LocalProfile } from "../domain/identity"
import type { HistoryEntry } from "../domain/historyTypes"
import { isItem, validateEntity, type Item, type WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceRole } from "../domain/permissions"
import type { StoredChange, StoredHistoryProgress, StoredWorkspaceSnapshot } from "../storageJournalRecords"
import { activeHistoryDifference } from "../crdtHistory"
import type { WorkspaceAdmissionBase, WorkspaceAdmissionSource, WorkspaceAdmissionResult } from "../product-replica"
import type { ArchivedStorageCoverageRequest } from "./archivedSnapshotCoverage"
import { decodeWorkspaceReplicaPayload, mergeWorkspaceReplicaDelta, type WorkspaceDeltaBase,
  type WorkspaceReplicaDelta, type WorkspaceReplicaSnapshot } from "../product-replica/workspaceReplicaPayload"
import { listWorkspaceAttachments } from "./workspaceAttachments"
import type { projectCausalReview } from "./workspaceReviewProjection"
import { encodeWorkspaceReplica, fingerprintIncomingReplica, type WorkspaceReplicaDraft } from "./workspaceReplicaEncoding"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import type { WorkspaceBundleExportRequest, exportStoredWorkspaceBundles, importWorkspaceBundle } from "./workspaceBundleWorkerOperations"
import type { WorkspaceRecoveryRequest, inspectWorkspaceRecoveryFile } from "./workspaceRecoveryWorkerOperations"
import type { WorkspaceDocumentSummary } from "./workspaceDocumentSummary"
import type { IdentityLocalBoardChoicePlan } from "../domain/localBoardOwnership"
import type { RemoteCausalSourceRequest, prepareRemoteCausalSource } from "./workspaceCausalSource"
import type { StoredDeltaAdmissionRequest, StoredDeltaAdmissionResult, StoredRetainedDeltaBaseRequest,
  readStoredRetainedDeltaBase } from "./workspaceDeltaAdmissionOperation"
import type { ReplicaAutomationRoute } from "../domain/replicaAutomationRoutes"
import type { AttachmentReference } from "../app/workspaceMetadata"
import type { IncomingWorkspacePreflight } from "./workspaceIncomingAdmission"
import type { IncomingWorkspaceCommitRequest, IncomingWorkspaceCommitResult } from "./workspaceIncomingCommit"
import type { WorkspaceReclassificationRequest, WorkspaceReclassificationResult } from "./workspaceStartupAdmission"
import type { WorkspaceDocumentDiagnostic } from "../workspaceAvailability"
import type { PeerHistoryReceiveOperation } from "./peerHistoryReceiveWorkerOperation"
import type { WorkspaceCommandRequest, WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import type { WorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import type { WorkspaceEditorSnapshot } from "../workspaceEditorDocument"

export type WorkspaceDocumentInspection =
  | { kind: "metadata"; bytes: Uint8Array }
  | { kind: "stored-admission-metadata"; bytes: Uint8Array }
  | { kind: "history-difference"; bytes: Uint8Array; workspaceId: string; previousHeads: string[]; heads: string[] }
  | { kind: "archive-frontier"; bytes: Uint8Array; genesisHash: string }
  | { kind: "departure-files"; bytes: string }
  | { kind: "archived-item"; bytes: Uint8Array; workspaceId: string; entityId: string }
  | { kind: "replica-publish"; draft: WorkspaceReplicaDraft; bytes: Uint8Array; produceDelta: boolean; previous?: WorkspaceDeltaBase }
  | { kind: "replica-fingerprint"; snapshot: WorkspaceReplicaSnapshot }
  | { kind: "replica-decode"; plaintext: Uint8Array; workspaceId: string }
  | { kind: "replica-merge"; delta: WorkspaceReplicaDelta; bytes: Uint8Array }
  | { kind: "raw-evidence"; bytes: Uint8Array; changes: Array<Pick<StoredChange, "changeHash" | "bytes">> }
  | ({ kind: "admission-base"; bytes: Uint8Array; projectionHeads: string[] } &
    Omit<WorkspaceAdmissionBase, "document">)

export type WorkspaceDocumentInspectionResults = {
  metadata: { id: string; ownerPersonId: string; title: string; archivedAt: string | null; heads: string[] }
  "stored-admission-metadata": { id: string; ownerPersonId: string; heads: string[] }
  "history-difference": ReturnType<typeof activeHistoryDifference>
  "archive-frontier": string[] | undefined
  "departure-files": { heads: string[]; files: BlobDescriptor[] }
  "archived-item": Item
  "replica-publish": Awaited<ReturnType<typeof encodeWorkspaceReplica>>
  "replica-fingerprint": Awaited<ReturnType<typeof fingerprintIncomingReplica>>
  "replica-decode": ReturnType<typeof decodeWorkspaceReplicaPayload>
  "replica-merge": ReturnType<typeof mergeWorkspaceReplicaDelta>
  "raw-evidence": ReturnType<typeof materializeRawEvidence>
  "admission-base": WorkspaceAdmissionBase | undefined
}

export type WorkspaceSnapshotAccess = WorkspaceDocumentInspectionResults["metadata"] & { role: WorkspaceRole }
export type WorkspaceDocumentInspectionResult = WorkspaceDocumentInspectionResults[WorkspaceDocumentInspection["kind"]]
export type StoredAttachmentAccessRequest = {
  kind: "stored-attachment-access"
  workspaceId: string
  reference: AttachmentReference
  authorization?: { profile: Pick<LocalProfile, "identity" | "device" | "certificate">; authorityFingerprint: string }
}
export type WorkspaceDocumentOperation = WorkspaceDocumentInspection
  | WorkspaceCommandRequest
  | WorkspaceGenesisRequest
  | PeerHistoryReceiveOperation
  | IncomingWorkspacePreflight
  | IncomingWorkspaceCommitRequest
  | ArchivedStorageCoverageRequest
  | WorkspaceBundleExportRequest
  | WorkspaceRecoveryRequest
  | StoredAttachmentAccessRequest
  | WorkspaceReclassificationRequest
  | StoredDeltaAdmissionRequest
  | StoredRetainedDeltaBaseRequest
  | RemoteCausalSourceRequest
  | { kind: "causal-review-dismissal"; workspaceId: string; changeHash: string; dismissed: boolean }
  | { kind: "stored-causal-preview"; workspaceId: string }
  | { kind: "stored-materialized-snapshot"; workspaceId: string }
  | { kind: "stored-history-baseline-id"; workspaceId: string }
  | { kind: "stored-workspace-archive-dates"; workspaceIds: string[] }
  | { kind: "history-progress"; workspaceId: string; mode: "read" | "initialize" }
  | { kind: "stored-editor-snapshot"; workspaceId: string }
  | { kind: "stored-editor-update"; workspaceId: string; heads: string[] }
  | { kind: "stored-identity-board-plan"; profile: Pick<LocalProfile, "identity" | "device" | "certificate">; excludedIds: string[] }
  | { kind: "workspace-bundle-import"; file: File }
  | { kind: "snapshot-access"; bytes: Uint8Array; profile: Pick<LocalProfile, "identity" | "device" | "certificate"> }
  | { kind: "stored-bytes"; workspaceId: string }
  | { kind: "stored-admitted-bytes"; workspaceId: string }
  | { kind: "stored-owner"; workspaceId: string }
  | { kind: "stored-member-profile"; workspaceId: string; personId: string }
  | { kind: "stored-workspace-summary"; workspaceId: string; classifyDefault?: boolean }
  | { kind: "stored-attachment-reference"; workspaceId: string; blobId: string }
  | { kind: "stored-replica-automation-routes"; workspaceId: string }
  | { kind: "stored-workspace-access"; workspaceId: string; profile: Pick<LocalProfile, "identity" | "device" | "certificate">;
    authorityFingerprint?: string }
  | { kind: "stored-access-control-graph"; workspaceId: string; heads: string[]; snapshot: Record<string, unknown> }
  | { kind: "stored-attachments"; workspaceId: string }
  | { kind: "stored-frontier"; workspaceId: string; heads: readonly string[]; source?: readonly string[] }
  | { kind: "item-history"; workspaceId: string; entityId: string; heads: string[] }
  | { kind: "basis-admission"; source: Omit<WorkspaceAdmissionSource, "receivedBasis">;
    coordinates: WorkerHistoryBasis; mode: "admission" | "import" }
export type WorkspaceDocumentResult = WorkspaceDocumentInspectionResult | WorkspaceSnapshotAccess |
  WorkspaceAdmissionResult | Uint8Array | string | boolean | HistoryEntry[] | BlobDescriptor[] | null
  | Awaited<ReturnType<typeof exportStoredWorkspaceBundles>> | Awaited<ReturnType<typeof importWorkspaceBundle>>
  | Awaited<ReturnType<typeof inspectWorkspaceRecoveryFile>>
  | WorkspaceDocumentSummary
  | { workspaceAccess: { role: WorkspaceRole; ownerPersonId: string } }
  | { accessControlGraph: Record<string, string[]> }
  | { memberProfileData: string | null }
  | { identityBoardPlan: IdentityLocalBoardChoicePlan }
  | { replicaAutomationRoutes: ReplicaAutomationRoute[] }
  | { causalReview: ReturnType<typeof projectCausalReview> }
  | { materializedSnapshot: StoredWorkspaceSnapshot | undefined }
  | { incomingCommit: IncomingWorkspaceCommitResult }
  | { peerReceive: WorkerHistoryBasis }
  | { editorUpdate: WorkspaceEditorUpdate }
  | { editorSnapshot: WorkspaceEditorSnapshot }
  | { historyProgress: StoredHistoryProgress }
  | { archiveDates: Array<[string, string | null]> }
  | { reclassification: WorkspaceReclassificationResult }
  | { deltaAdmission: StoredDeltaAdmissionResult }
  | { retainedDeltaBase: Awaited<ReturnType<typeof readStoredRetainedDeltaBase>> }
  | { attachmentAccess: { id: string; ownerPersonId: string; role?: WorkspaceRole } }
  | { attachmentReference: BlobDescriptor | undefined }
  | ReturnType<typeof prepareRemoteCausalSource>
export type WorkspaceDocumentJob = { id: number; request: WorkspaceDocumentOperation; telemetryEnabled: boolean }
export type WorkspaceDocumentReply = { id: number; result: WorkspaceDocumentResult }
  | { id: number; progress: WorkspaceExportProgress }
  | { id: number; error: string; fatal?: true; boundaryPending?: true; rejectedDocument?: WorkspaceDocumentDiagnostic }

export async function inspectWorkspaceDocument(request: WorkspaceDocumentInspection): Promise<WorkspaceDocumentInspectionResult> {
  if (request.kind === "replica-publish") return encodeWorkspaceReplica(request.draft, request.bytes, request.produceDelta, request.previous)
  if (request.kind === "replica-fingerprint") return fingerprintIncomingReplica(request.snapshot)
  if (request.kind === "replica-decode") return decodeWorkspaceReplicaPayload(request.plaintext, request.workspaceId)
  if (request.kind === "replica-merge") return mergeWorkspaceReplicaDelta(request.delta, request.bytes)
  if (request.kind === "raw-evidence") return materializeRawEvidence(request.bytes, request.changes)
  return inspectDocumentBytes(request)
}

type DocumentByteRequest = Extract<WorkspaceDocumentInspection, { kind: "metadata" | "departure-files" |
  "archived-item" | "archive-frontier" | "admission-base" | "stored-admission-metadata" | "history-difference" }>

function inspectDocumentBytes(request: DocumentByteRequest): WorkspaceDocumentInspectionResult {
  const doc = load<WorkspaceDocumentV2>(typeof request.bytes === "string" ? fromBase64Url(request.bytes) : request.bytes)
  try {
    switch (request.kind) {
      case "metadata": return { id: doc.id, ownerPersonId: doc.ownerPersonId, title: doc.title,
        archivedAt: doc.archivedAt ?? null, heads: getHeads(doc).sort() }
      case "stored-admission-metadata": return { id: doc.id, ownerPersonId: doc.ownerPersonId, heads: getHeads(doc).sort() }
      case "history-difference": {
        if (doc.id !== request.workspaceId || getHeads(doc).sort().join() !== request.heads.join()) {
          throw new Error("Stored workspace bytes do not match the commit frontier")
        }
        return activeHistoryDifference(request.previousHeads, doc, request.heads)
      }
      case "departure-files": return { heads: getHeads(doc).sort(), files: listWorkspaceAttachments(doc) }
      case "archived-item": return readArchivedItem(doc, request)
      case "archive-frontier": return readArchiveFrontier(doc, request.genesisHash)
      case "admission-base": return readProjectedAdmissionBase(doc, request)
    }
  } finally { free(doc) }
}

function readProjectedAdmissionBase(raw: Doc<WorkspaceDocumentV2>,
  { heads, projectionHeads, decisions, records, authorityIdentity }: Extract<DocumentByteRequest, { kind: "admission-base" }>):
  WorkspaceAdmissionBase | undefined {
  if (getHeads(raw).sort().join() !== [...heads].sort().join() || !hasHeads(raw, projectionHeads)) return
  const accepted = clone(view(raw, projectionHeads))
  try {
    const admittedDecisions = decisions.filter(decision => decision.status.type === "admitted")
    const admittedHashes = new Set(admittedDecisions.map(decision => decision.hash))
    return { document: save(accepted), heads: projectionHeads, decisions: admittedDecisions, authorityIdentity,
      records: records.filter(record => record.signed.payload.hashes.some(hash => admittedHashes.has(hash))) }
  } finally { free(accepted) }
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

function readArchiveFrontier(doc: Doc<WorkspaceDocumentV2>, genesisHash: string): string[] | undefined {
  if (hasHeads(doc, [genesisHash])) return undefined
  const heads = getHeads(doc)
  if (!heads.length || heads.length > 256 || getMissingDeps(doc, heads).length) {
    throw new Error("Storage snapshot does not contain a complete archived frontier")
  }
  return heads
}

export async function inspectWorkspaceSnapshotAccess(bytes: Uint8Array,
  decideRole: (doc: Doc<WorkspaceDocumentV2>) => Promise<WorkspaceRole>): Promise<WorkspaceSnapshotAccess> {
  const doc = load<WorkspaceDocumentV2>(bytes)
  try { return { id: doc.id, ownerPersonId: doc.ownerPersonId, title: doc.title,
    archivedAt: doc.archivedAt ?? null, heads: getHeads(doc).sort(), role: await decideRole(doc) } }
  finally { free(doc) }
}
