import { defaultStorage } from "../storage"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceAuthorityRecord, WorkspaceMeshCredential } from "../app/peer/peerStore"
import { authorityFromCredential, peerStore } from "../app/peer/peerStore"
import { readWorkspaceSigningAuthority, workspaceAuthorityEvidence } from "../app/peer/workspaceSigningAuthority"
import { defaultProofStore } from "../domain/proofs"
import type { WorkspaceGrant } from "../domain/model"
import { readWorkspaceRevisionRecord } from "../storageJournal"
import { canonicalAuthorityJson, scopeAuthorityFingerprint } from "./authorityFingerprint"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { evaluateWorkspaceCheckpointInWorker } from "./workspaceEnginePolicy"

type Projection = { workspaceId: string; revision: string; fingerprint: string;
  previous: WorkspaceAuthorityRecord | WorkspaceMeshCredential | null; projected: WorkspaceAuthorityRecord | WorkspaceMeshCredential;
  credential: WorkspaceMeshCredential | null; retired?: boolean; profile: LocalProfile; assertActive(): void }

/** Caller holds the workspace mutation lock through checkpoint commit and this projection. */
export async function publishVerifiedWorkspaceAuthorityProjection(input: Projection): Promise<void> {
  const { workspaceId, revision, fingerprint, credential, retired, profile, assertActive } = input
  assertActive()
  const saved = await readWorkspaceRevisionRecord(workspaceId)
  if (saved?.revision !== revision || saved.workspaceEngine?.authorityFingerprint !== fingerprint) throw new Error("Workspace authority changed during projection")
  let certificates = [profile.certificate]
  let identityViewDigest: string | undefined
  if (profile.certificate.payload.issuerCertificateHash !== null) {
    const { requireIdentityAuthorityView } = await import("../app/identity/identityAuthorityStore")
    const { identityDeviceCertificateChain } = await import("@meta-uber/mesh-identity")
    const view = await requireIdentityAuthorityView(profile.identity.personId)
    certificates = await identityDeviceCertificateChain(profile.identity, view, profile.device.deviceId)
    identityViewDigest = view.viewDigest
  }
  const { recoveryAuthority: plan } = await evaluateWorkspaceCheckpointInWorker(saved.workspaceEngine.configuration, null, saved.workspaceEngine.bytes,
    { type: retired ? "planRetiredAuthority" : "planActiveAuthority", workspaceId, identity: profile.identity, certificates, credential })
  if (!plan) throw new Error("Workspace projection does not match verified authority")
  const config = JSON.parse(saved.workspaceEngine.configuration) as { archiveAuthority?: unknown }
  const verified = await verifyWorkspaceProjection(input, plan, config.archiveAuthority)
  if (verified.fingerprint !== fingerprint) throw new Error("Workspace projection fingerprint changed")
  const { grant } = verified
  await projectAuthority(input)
  if (grant) await defaultProofStore.putGrant(grant.payload.grantId, grant)
  assertActive()
  await verifyStoredAuthority(input, plan, grant)
  assertActive()
  if (identityViewDigest) {
    const { readIdentityAuthorityView } = await import("../app/identity/identityAuthorityStore")
    if ((await readIdentityAuthorityView(profile.identity.personId))?.viewDigest !== identityViewDigest) throw new Error("Identity authority changed during projection")
  }
  if (await defaultStorage.readWorkspaceRevision(workspaceId) !== revision) throw new Error("Workspace authority changed during projection")
}

type RecoveryPlan = NonNullable<Awaited<ReturnType<typeof evaluateWorkspaceCheckpointInWorker>>["recoveryAuthority"]>

export async function verifyWorkspaceProjection(input: Pick<Projection, "workspaceId" | "projected" | "profile">,
  plan: RecoveryPlan, archiveAuthority: unknown) {
  const { workspaceId, projected, profile } = input
  if (plan.workspaceId !== workspaceId || plan.personId !== profile.identity.personId || plan.deviceId !== profile.device.deviceId ||
      projected.workspaceId !== workspaceId || canonicalAuthorityJson(workspaceAuthorityEvidence(projected, plan.authority.genesisOwner.personId)) !== canonicalAuthorityJson(plan.authority)) {
    throw new Error("Workspace projection does not match verified authority")
  }
  if (scopeAuthorityFingerprint(projected.scopeAuthoritySnapshot) !== scopeAuthorityFingerprint(archiveAuthority) ||
      (plan.kind === "member" || plan.kind === "retired-member") && canonicalAuthorityJson(projected.localGrant ?? null) !== canonicalAuthorityJson(plan.grant ?? null)) {
    throw new Error("Workspace projection does not match verified access")
  }
  const binding = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: plan.authority.genesisOwner.personId },
    { authority: projected, invalid: false })
  return { fingerprint: binding.fingerprint, grant: plan.kind === "local-owner" ? undefined : plan.grant as WorkspaceGrant | undefined }
}

function publicAuthority(record: WorkspaceAuthorityRecord | WorkspaceMeshCredential) {
  return "transportSecret" in record ? authorityFromCredential(record) : record
}

async function projectAuthority({ workspaceId, previous, projected }: Projection) {
  const current = await readWorkspaceSigningAuthority(workspaceId)
  const before = previous && publicAuthority(previous)
  const next = publicAuthority(projected)
  const actual = canonicalAuthorityJson(current.authority)
  if (current.invalid) throw new Error("Workspace authority changed during projection")
  if (actual === canonicalAuthorityJson(next)) return
  if (actual !== canonicalAuthorityJson(before)) throw new Error("Workspace authority changed during projection")
  await peerStore.compareAndSetVerifiedWorkspaceAuthority(before, next)
}

async function verifyStoredAuthority({ workspaceId, fingerprint }: Projection, plan: RecoveryPlan, grant?: WorkspaceGrant) {
  const savedAuthority = await readWorkspaceSigningAuthority(workspaceId)
  if (savedAuthority.invalid || !savedAuthority.authority ||
      (await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: plan.authority.genesisOwner.personId }, savedAuthority)).fingerprint !== fingerprint) {
    throw new Error("Stored workspace projection does not match the checkpoint")
  }
  if (plan.kind === "member" && (!grant || canonicalAuthorityJson(await defaultProofStore.getGrant(grant.payload.grantId)) !== canonicalAuthorityJson(grant))) {
    throw new Error("Stored workspace grant does not match the checkpoint")
  }
}
