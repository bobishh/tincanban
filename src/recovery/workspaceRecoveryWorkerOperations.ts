import type { LocalProfile } from "../domain/identity"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica/workspaceAdmission"
import { WasmStateCore } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { openHistoryRecoveryFile } from "./historyRecoveryFile"
import { decodeWorkspaceRecoveryEvidence } from "./workspaceHistoryRecoveryDecode"
import { verifyDecodedPeerHistoryRecoveryCoverage } from "./peerHistoryRecoveryCoverage"
import { recoverWorkspaceEvidence, recoveryEngineArchiveBaselines } from "./workspaceRecoveryEngine"
import type { StoredWorkspaceSnapshot } from "../storageJournal"

export type WorkspaceRecoveryRequest = { kind: "workspace-recovery-admission"; file: Blob; words: string } & (
  { mode: "inspect" } | { mode: "restore"; workspaceId: string; profile: Pick<LocalProfile, "identity" | "certificate">;
    currentAuthority: WorkspaceWriteAuthorityEvidence | null; currentScopeAuthority?: unknown; accessEpoch?: number })

/** Authenticate the backup and admit original signed history without durable writes. */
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
  const { archiveAuthority, profile, row } = recoveryAdmissionInput(decoded, request)
  const baselines = await recoveryEngineArchiveBaselines(decoded.journal, row, records, ensureCurrent)
  const { authority, ...admitted } = recoverWorkspaceEvidence({ workspaceId, decoded, profile, archiveAuthority, baselines,
    authority: request.mode === "restore" ? request.currentAuthority : null,
    accessEpoch: request.mode === "restore" ? request.accessEpoch : undefined })
  if (request.mode === "inspect") return { preview: { workspaceId, personId, manifest } }
  return { restoration: { admitted, authority, archiveAuthority, decoded, records, replicas: transfer.replicas, manifest: transfer.manifest } }
}

function readBackupAuthority(decoded: Awaited<ReturnType<typeof decodeWorkspaceRecoveryEvidence>>) {
  const control = decoded.auxiliary.get("workspace-control/access") as { authorization?: { authority?: WorkspaceWriteAuthorityEvidence };
    authority?: { scopeAuthoritySnapshot?: unknown }; credential?: { scopeAuthoritySnapshot?: unknown } } | undefined
  const backupAuthority = control?.authorization?.authority
  if (!backupAuthority?.genesisOwner || !backupAuthority.currentOwner || !Array.isArray(backupAuthority.currentOwner.certificates)) {
    throw new Error("Recovery signed workspace authority is missing")
  }
  const backupScope = control?.authority?.scopeAuthoritySnapshot ?? control?.credential?.scopeAuthoritySnapshot
  return { backupAuthority, backupScope }
}

function recoveryAdmissionInput(decoded: Awaited<ReturnType<typeof decodeWorkspaceRecoveryEvidence>>, request: WorkspaceRecoveryRequest) {
  const { backupAuthority, backupScope } = readBackupAuthority(decoded)
  const currentScope = request.mode === "restore" ? request.currentScopeAuthority : undefined
  const archiveAuthority: unknown = currentScope && backupScope ? WasmStateCore.mergeScopeAuthoritySnapshots(currentScope, backupScope, 0) : currentScope ?? backupScope
  const profile = request.mode === "restore" ? request.profile : {
    identity: { personId: backupAuthority.currentOwner.personId }, certificate: backupAuthority.currentOwner.certificates[0],
  } as Pick<LocalProfile, "identity" | "certificate">
  if (!profile.certificate) throw new Error("Recovery authority has no owner device certificate")
  const row = decoded.journal.snapshots[0]?.value as StoredWorkspaceSnapshot | undefined
  if (!row) throw new Error("Recovery workspace snapshot is missing")
  return { archiveAuthority, profile, row }
}
