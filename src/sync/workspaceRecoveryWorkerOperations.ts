import { openHistoryRecoveryFile } from "./historyRecoveryFile"
import { decodeWorkspaceRecoveryEvidence } from "./workspaceHistoryRecoveryDecode"
import { verifyDecodedPeerHistoryRecoveryCoverage } from "./peerHistoryRecoveryCoverage"
import { admitWorkspaceHistoryRecovery, type WorkspaceRecoveryCurrentAuthority } from "./workspaceHistoryRecoveryAdmission"

export type WorkspaceRecoveryRequest = { kind: "workspace-recovery-admission"; file: Blob; words: string } & (
  { mode: "inspect" } |
  { mode: "restore"; workspaceId: string; personId: string; currentAuthority: WorkspaceRecoveryCurrentAuthority | null }
)

/** Pure verification. Only the caller can activate the verified rows under a current identity. */
export async function inspectWorkspaceRecoveryFile(request: WorkspaceRecoveryRequest) {
  const { header, transfer, records } = await openHistoryRecoveryFile(request.file, request.words)
  const { workspaceId, identityRecovery: { personId } } = header
  if (request.mode === "restore" && (request.workspaceId !== workspaceId || request.personId !== personId)) {
    throw new Error("Recovery file does not match the confirmed workspace or identity")
  }
  const decoded = await decodeWorkspaceRecoveryEvidence(records, workspaceId)
  const manifest = records.at(-1)
  if (manifest?.kind !== "history-recovery-manifest") throw new Error("Recovery final manifest is missing")
  const ensureCurrent = () => {}
  await verifyDecodedPeerHistoryRecoveryCoverage(decoded, manifest, ensureCurrent, records)
  const admitted = await admitWorkspaceHistoryRecovery({ workspaceId, decoded, records,
    currentAuthority: request.mode === "restore" ? request.currentAuthority : null, ensureCurrent })
  if (request.mode === "inspect") return { preview: { workspaceId, personId, manifest } }
  return { restoration: { admitted, decoded, records, replicas: transfer.replicas, manifest: transfer.manifest } }
}
