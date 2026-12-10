import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceGrant } from "../domain/model"
import { openHistoryRecoveryFile } from "./historyRecoveryFile"
import { decodeWorkspaceRecoveryEvidence } from "./workspaceHistoryRecoveryDecode"
import { verifyDecodedPeerHistoryRecoveryCoverage } from "./peerHistoryRecoveryCoverage"
import { admitWorkspaceHistoryRecovery, type WorkspaceRecoveryCurrentAuthority } from "./workspaceHistoryRecoveryAdmission"
import { recoveryProjectionAccess } from "./workspaceRecoveryAccess"
import { admitWorkspaceEngineBootstrap, readWorkspaceEngineDocument } from "./workspaceEnginePolicy"
import { authorityValidationFingerprint, canonicalAuthorityJson } from "./authorityFingerprint"
import type { WorkspaceAuthorityRecord, WorkspaceMeshCredential } from "./peerStore"

export type WorkspaceRecoveryRequest = { kind: "workspace-recovery-admission"; file: Blob; words: string } & (
  { mode: "inspect" } |
  { mode: "restore"; workspaceId: string; profile: Pick<LocalProfile, "identity" | "certificate">;
    currentAuthority: WorkspaceRecoveryCurrentAuthority | null; currentCredential?: WorkspaceMeshCredential | null }
)

/** Pure verification. Only the caller can activate the verified rows under a current identity. */
export async function inspectWorkspaceRecoveryFile(request: WorkspaceRecoveryRequest) {
  const { header, transfer, records } = await openHistoryRecoveryFile(request.file, request.words)
  const { workspaceId, identityRecovery: { personId } } = header
  if (request.mode === "restore" && (request.workspaceId !== workspaceId || request.profile.identity.personId !== personId)) {
    throw new Error("Recovery file does not match the confirmed workspace or identity")
  }
  const decoded = await decodeWorkspaceRecoveryEvidence(records, workspaceId)
  const manifest = records.at(-1)
  if (manifest?.kind !== "history-recovery-manifest") throw new Error("Recovery final manifest is missing")
  const ensureCurrent = () => {}
  await verifyDecodedPeerHistoryRecoveryCoverage(decoded, manifest, ensureCurrent, records)
  const baselines: WorkspaceHistoryBaseline[] = []
  const admitted = await admitWorkspaceHistoryRecovery({ workspaceId, decoded, records, ensureCurrent,
    currentAuthority: request.mode === "restore" ? request.currentAuthority : null,
    retainEngineBaseline: request.mode === "restore" ? baseline => baselines.push(baseline) : undefined })
  if (request.mode === "inspect") return { preview: { workspaceId, personId, manifest } }
  const control = decoded.auxiliary.get("workspace-control/access") as {
    authority: WorkspaceAuthorityRecord | null; credential: WorkspaceMeshCredential | null
  }
  const access = recoveryProjectionAccess(admitted, request.currentAuthority, control, request.currentCredential)
  const { snapshot, admission, authority } = admitted
  const workspaceEngine = admitWorkspaceEngineBootstrap({ workspaceId, document: snapshot.bytes, profile: request.profile,
    authority, archiveAuthority: access.authority.scopeAuthoritySnapshot,
    grant: (access.credential?.localGrant ?? access.authority.localGrant) as WorkspaceGrant | undefined,
    fingerprint: canonicalAuthorityJson({ authority, credential: authorityValidationFingerprint(access.authority) }),
    proofs: admission.verifiedAuthorizations, baselines: baselines.length ? baselines.reverse() : undefined })
  const document = Automerge.load(readWorkspaceEngineDocument(workspaceEngine))
  try {
    if (Automerge.getHeads(document).sort().join() !== [...snapshot.heads].sort().join()) {
      throw new Error("The shared workspace journal has not admitted the recovery frontier")
    }
  } finally { Automerge.free(document) }
  return { restoration: { admitted, access, workspaceEngine, decoded, records, replicas: transfer.replicas, manifest: transfer.manifest } }
}
