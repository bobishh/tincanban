export { computeWorkspaceAdmission, computeWorkspaceDocumentAdmission,
  type IncomingAuthorizationBundle, type WorkspaceAdmissionBase, type WorkspaceAdmissionInput,
  type WorkspaceAdmissionSource, type WorkspaceAdmissionResult, type WorkspaceWriteAuthorityEvidence } from "./workspaceAdmission"
export type { WorkspaceChangeAuthorization } from "./workspaceAuthorizationRecords"
export { verifyAutomationApprovalIssuer } from "./historicalAutomationAuthority"
export { parseRustyScopePolicyReceipt, verifyRustyWriterPolicyReceipt, type RustyScopePolicyReceipt } from "./rustyScopePolicy"
export { parseAttachmentLocators, mergeAttachmentLocators } from "./attachmentIndex"
export type { AttachmentLocator } from "./attachmentLocator"
export type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig } from "./config"
export { prepareWorkspaceReplicaDelta, readWorkspaceReplicaSnapshot, type WorkspaceDeltaBase, type WorkspaceReplicaSnapshot } from "./workspaceReplicaPayload"
export { legacyHistoryReader, legacyHistoryUsesReplica, parseWireHistoryBaseline, verifyReceivedWireHistoryBaseline, verifyReceivedHistoryBaseline,
  reverifyStoredHistoryBaseline, type HistoryBaselineFetchPort, type StoredHistoryBaselineEvidence, type WireHistoryBaseline } from "./historyBaselineReceiver"
export { captureOwnerHistorySnapshot, ownerHistorySnapshotRouting, parseOwnerHistorySnapshot, parseWorkspaceHistorySnapshot,
  parseStorageHistorySnapshot, resolveOwnerHistorySnapshot, verifyOwnerHistorySnapshot,
  type OwnerHistorySnapshot, type StorageHistorySnapshot, type WorkspaceHistorySnapshot } from "./ownerHistorySnapshot"
export { capturePeerHistoryBackup, openPeerHistoryBackupEntry, preparePeerHistoryBackupBasis, readPeerHistoryBackupBasis,
  type PeerHistoryBackup, type PeerHistoryBackupEntry } from "./peerHistoryBackup"
export { readPeerHistoryProofs, type PeerHistoryPlaintextFetch } from "./peerHistoryProofs"
