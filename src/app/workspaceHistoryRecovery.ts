import type { WorkspaceWriteAuthorityEvidence } from "../product-replica"
import type { LocalProfile } from "../domain/identity"
import type { inspectWorkspaceRecoveryFile } from "../recovery/workspaceRecoveryWorkerOperations"
import type { WorkspaceAuthorityRecord, WorkspaceMeshCredential } from "./peer/peerStore"
import type { useAppCore } from "./useAppCore"
export type PrivateWorkspaceRecoveryInspection = { workspaceId: string; personId: string; coverage: "complete" | "incomplete"; missingCount: number }
export type PrivateWorkspaceRecoveryBackup = { file: Blob; words: string; coverage: "complete" | "incomplete"; missingCount: number }

export async function createPrivateWorkspaceRecovery(core: ReturnType<typeof useAppCore>,
  workspaceId: string): Promise<PrivateWorkspaceRecoveryBackup> {
  return (await import("./workspacePrivateRecoveryExport")).createWorkspacePrivateRecovery(core.tincanban, workspaceId, core.sync?.readArchiveObject)
}

type RecoverySource = { file: Blob; words: string; recoveryId: string }
type Restoration = NonNullable<Awaited<ReturnType<typeof inspectWorkspaceRecoveryFile>>["restoration"]>
const inspected = new WeakMap<PrivateWorkspaceRecoveryInspection, RecoverySource>()

/** Authenticate the backup and its signed workspace evidence before showing a preview. */
export async function inspectPrivateWorkspaceRecovery(file: Blob, words: string): Promise<PrivateWorkspaceRecoveryInspection> {
  const { verifyWorkspaceRecoveryInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
  const result = await verifyWorkspaceRecoveryInWorker({ kind: "workspace-recovery-admission", mode: "inspect", file, words })
  if (!("preview" in result) || !result.preview) throw new Error("Workspace recovery preview is unavailable")
  const { workspaceId, personId, manifest } = result.preview
  const { recoveryMissingCount } = await import("../recovery/historyRecoveryArchive")
  const missingCount = recoveryMissingCount(manifest)
  const preview = Object.freeze({ workspaceId, personId, coverage: manifest.coverage, missingCount })
  const { sha256 } = await import("@noble/hashes/sha2.js")
  const hash = sha256.create().update(new TextEncoder().encode(JSON.stringify(["workspace-recovery-v1", workspaceId, personId])))
  const reader = file.stream().getReader()
  try {
    for (;;) { const part = await reader.read(); if (part.done) break; hash.update(part.value) }
  } finally { reader.releaseLock() }
  const digest = hash.digest().slice(0, 16)
  digest[6] = (digest[6]! & 15) | 80; digest[8] = (digest[8]! & 63) | 128
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
  const recoveryId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  inspected.set(preview, { file, words, recoveryId })
  return preview
}

/** Restore verified original evidence and publish its admitted checkpoint under one revision. */
export async function restorePrivateWorkspaceRecovery(core: ReturnType<typeof useAppCore>,
  inspection: PrivateWorkspaceRecoveryInspection, replace: boolean): Promise<void> {
  const source = inspected.get(inspection)
  if (!source) throw new Error("Inspect the recovery file before restoring it")
  const profile = core.tincanban.getCurrentProfile()
  if (!profile || profile.identity.personId !== inspection.personId) throw new Error("Recovery identity does not match the current profile")
  const { defaultStorage } = await import("../storage")
  const root = await defaultStorage.loadPersonalRoot()
  if (!root || root.identity.personId !== inspection.personId || !root.workspaces[inspection.workspaceId] || root.workspaces[inspection.workspaceId]?.forgotten) {
    throw new Error("Recovery requires an active personal-root reference")
  }
  const ensureCurrent = () => {
    const current = core.tincanban.getCurrentProfile()
    if (!current || current.identity.personId !== profile.identity.personId || current.device.deviceId !== profile.device.deviceId ||
        current.certificate.signature !== profile.certificate.signature) throw new Error("Recovery identity changed")
  }
  const { withWorkspaceMutation } = await import("../workspaceMutation")
  await withWorkspaceMutation(inspection.workspaceId, async () => {
    const { openWorkspaceJournal } = await import("../storageJournal")
    const { persistRuntimeCheckpoint, completeRecoveryProjection } = await import("../runtime/workspaceCommit")
    const { publishVerifiedWorkspaceAuthorityProjection } = await import("../runtime/workspaceAuthorityProjection")
    const { current, previous, restoration } = await admitRecovery(inspection.workspaceId, source, profile, replace, ensureCurrent)
    const { admitted } = restoration
    const { projected, credential, fingerprint } = await recoveryProjection(inspection.workspaceId, restoration, profile, previous)
    const checkpoint = { bytes: admitted.checkpoint, configuration: admitted.configuration, authorityFingerprint: fingerprint,
      reviewPending: admitted.reviewPending }
    await retainRecovery(inspection, source, restoration, !!current && current.recoveryId !== source.recoveryId, ensureCurrent)
    ensureCurrent()
    const committed = await persistRuntimeCheckpoint(await openWorkspaceJournal(), inspection.workspaceId, current?.revision ?? null,
      { kind: "recover", recoveryId: source.recoveryId, checkpoint, projection: { bytes: admitted.document, heads: admitted.heads,
        state: admitted.state, historyBaselineId: admitted.historyBaselineId ?? undefined } }, ensureCurrent)
    if (!committed.matched || !committed.updated?.workspaceEngine) throw new Error("Workspace changed during recovery")
    await publishVerifiedWorkspaceAuthorityProjection({ workspaceId: inspection.workspaceId, revision: committed.updated.revision,
      fingerprint, previous, projected, profile, assertActive: ensureCurrent, credential })
    ensureCurrent()
    await completeRecoveryProjection(await openWorkspaceJournal(), inspection.workspaceId, committed.updated.revision,
      source.recoveryId, fingerprint, ensureCurrent)
  })
  await core.tincanban.reconcile?.()
}

async function admitRecovery(workspaceId: string, source: RecoverySource, profile: LocalProfile, replace: boolean, ensureCurrent: () => void) {
  const { readWorkspaceSigningAuthority, workspaceAuthorityEvidence } = await import("./peer/workspaceSigningAuthority")
  const { readWorkspaceRevisionRecord } = await import("../storageJournal")
  const { assertRecoveryComplete } = await import("../recovery/pendingWorkspaceRecovery")
  const { verifyWorkspaceRecoveryInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
  ensureCurrent()
  const current = await readWorkspaceRevisionRecord(workspaceId)
  assertRecoveryComplete(current, source.recoveryId)
  const stored = await readWorkspaceSigningAuthority(workspaceId)
  if (stored.invalid) throw new Error("Current workspace authority is invalid")
  if (current && current.recoveryId !== source.recoveryId && !replace) throw new Error("Workspace copy already exists")
  const currentAuthority = stored.authority && workspaceAuthorityEvidence(stored.authority,
    stored.authority.genesisOwnerPersonId ?? stored.authority.ownerPersonId)
  if (stored.authority && !currentAuthority) throw new Error("Current workspace authority is unavailable")
  const result = await verifyWorkspaceRecoveryInWorker({ kind: "workspace-recovery-admission", mode: "restore", file: source.file,
    words: source.words, workspaceId, profile, currentAuthority: currentAuthority ?? null,
    currentScopeAuthority: stored.authority?.scopeAuthoritySnapshot })
  if (!("restoration" in result) || !result.restoration) throw new Error("Workspace recovery evidence is unavailable")
  return { current, previous: stored.authority, restoration: result.restoration }
}

async function recoveryProjection(workspaceId: string, restoration: Restoration, profile: LocalProfile,
  previous: WorkspaceAuthorityRecord | WorkspaceMeshCredential | null) {
  const { evaluateWorkspaceCheckpointInWorker } = await import("../runtime/workspaceEnginePolicy")
  const { verifyWorkspaceProjection } = await import("../runtime/workspaceAuthorityProjection")
  const { admitted, decoded } = restoration
  const control = decoded.auxiliary.get("workspace-control/access") as { authority?: WorkspaceAuthorityRecord | null;
    credential?: WorkspaceMeshCredential | null } | undefined
  const planResult = await evaluateWorkspaceCheckpointInWorker(admitted.configuration, null, admitted.checkpoint,
    { type: "planRecoveryAuthority", workspaceId, identity: profile.identity,
      certificates: [profile.certificate], credential: profile.identity.personId === restoration.authority.currentOwner.personId ? null : control?.credential ?? null })
  const plan = planResult.recoveryAuthority
  if (!plan) throw new Error("Workspace recovery authority is unavailable")
  const projected = previous ?? control?.authority ?? (plan.kind === "local-owner" && originalOwner(workspaceId, plan.authority))
  if (!projected) throw new Error("Recovery authority projection is unavailable")
  const { fingerprint } = await verifyWorkspaceProjection({ workspaceId, projected, profile }, plan, restoration.archiveAuthority)
  return { projected, credential: plan.kind === "member" ? control?.credential ?? null : null, fingerprint }
}

function originalOwner(workspaceId: string, a: WorkspaceWriteAuthorityEvidence): WorkspaceAuthorityRecord | undefined {
  if (a.genesisOwner.personId === a.currentOwner.personId &&
      a.genesisOwner.publicKey === a.currentOwner.publicKey && a.genesisEpoch === 1 &&
      !a.ownershipTransfers.length && !a.successionClaims.length && !a.revocations.length && !a.deviceRevocations.length && !a.departures.length) {
    return { version: 1, workspaceId, genesisOwnerPersonId: a.genesisOwner.personId,
      ownerPersonId: a.currentOwner.personId, ownerPublicKey: a.currentOwner.publicKey, ownerCertificates: a.currentOwner.certificates,
      epoch: a.currentEpoch, updatedAt: new Date().toISOString(), catalog: {} }
  }
}

async function retainRecovery(inspection: PrivateWorkspaceRecoveryInspection, source: RecoverySource,
  { decoded, records }: Restoration, replacing: boolean, ensureCurrent: () => void) {
  const { retainWorkspaceRecoveryJournal } = await import("../recovery/workspaceHistoryRecoveryJournal")
  const { retainWorkspaceRecoveryArchives } = await import("../recovery/workspaceHistoryRecoveryArchives")
  const { retainWorkspaceRecoveryObjects } = await import("../recovery/workspaceHistoryRecoveryObjects")
  const { retainDecodedPeerHistoryRecovery } = await import("../recovery/workspacePeerHistoryRecoveryObjects")
  if (replacing) {
    const { retainCurrentWorkspaceRecovery } = await import("../recovery/workspaceHistoryRecoveryEvidence")
    await retainCurrentWorkspaceRecovery(inspection.personId, inspection.workspaceId, source.recoveryId, ensureCurrent)
  }
  await retainWorkspaceRecoveryJournal(inspection.personId, inspection.workspaceId, source.recoveryId, "import", decoded.journal, ensureCurrent)
  await retainWorkspaceRecoveryArchives(inspection.personId, inspection.workspaceId, source.recoveryId, records, ensureCurrent)
  await retainWorkspaceRecoveryObjects(inspection.personId, inspection.workspaceId, source.recoveryId, records, ensureCurrent)
  await retainDecodedPeerHistoryRecovery(inspection.personId, inspection.workspaceId, decoded, ensureCurrent)
  const { writeStoredAttachmentStream } = await import("../attachments")
  for (const attachment of decoded.attachments) {
    async function* bytes() { yield attachment.bytes }
    await writeStoredAttachmentStream(attachment.descriptor, bytes(), ensureCurrent)
  }
}
