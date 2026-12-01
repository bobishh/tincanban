export { computeWorkspaceAdmission, computeWorkspaceDocumentAdmission,
  type IncomingAuthorizationBundle, type WorkspaceAdmissionBase, type WorkspaceAdmissionInput,
  type WorkspaceAdmissionSource, type WorkspaceAdmissionResult, type WorkspaceWriteAuthorityEvidence } from "./workspaceAdmission"
export type { WorkspaceChangeAuthorization } from "./workspaceAuthorizationRecords"
export { verifyAutomationApprovalIssuer } from "./historicalAutomationAuthority"
export { parseRustyScopePolicyReceipt, verifyRustyWriterPolicyReceipt, type RustyScopePolicyReceipt } from "./rustyScopePolicy"
export { parseAttachmentLocators, mergeAttachmentLocators } from "./attachmentIndex"
export type { AttachmentLocator } from "./attachmentLocator"
export type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig } from "./config"
export { encodeWorkspaceDocumentChanges, readWorkspaceReplicaSnapshot, type WorkspaceReplicaSnapshot } from "./workspaceReplicaPayload"
export { parseWireHistoryBaseline, verifyReceivedWireHistoryBaseline, verifyReceivedHistoryBaseline,
  reverifyStoredHistoryBaseline, type HistoryBaselineFetchPort, type StoredHistoryBaselineEvidence, type WireHistoryBaseline } from "./historyBaselineReceiver"
export { captureOwnerHistorySnapshot, ownerHistorySnapshotRouting, parseOwnerHistorySnapshot, verifyOwnerHistorySnapshot,
  type OwnerHistorySnapshot } from "./ownerHistorySnapshot"
