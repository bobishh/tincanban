import type { WorkspaceOwnershipExchange } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../../domain/identity"
import { withWorkspaceMutation } from "../../workspaceMutation"
import { checkStorageFailureHook } from "../../storage"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceRevisionRecord } from "../../storageJournal"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"
import { refreshWorkspaceEngineAuthority } from "../../runtime/workspaceEngineJournal"
import { commitWorkspaceAuthority } from "../../runtime/workspaceCommit"
import { coversStoredWorkspaceFrontier } from "../../runtime/workspaceDocumentWorkerClient"
import { peerStore, authorityFromCredential, type WorkspaceMeshCredential } from "./peerStore"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { applyOwnershipSteps, ownershipTransferReceipt, planOwnershipMerge, preflightScopeAuthoritySnapshot } from "./workspaceOwnershipScope"
import { meshCatalog } from "./workspaceConnectionState"
import { resumePendingWorkspaceAuthority } from "./workspaceOwnerRevocation"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import type { BrowserWorkspaceRuntime, WorkspaceSuccessionExchange } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import { canonicalAuthorityJson } from "../../runtime/authorityFingerprint"

function verifiedScope(value: unknown): NonNullable<WorkspaceMeshCredential["scopeAuthoritySnapshot"]> {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("genesis" in value) ||
      !("grants" in value) || !("grantIssuers" in value) || !("revocations" in value) || !("controlTransfers" in value)) {
    throw new Error("Workspace succession scope authority is invalid")
  }
  const { genesis, grants, grantIssuers, revocations, controlTransfers } = value
  if (!Array.isArray(grants) || !Array.isArray(grantIssuers) || !Array.isArray(revocations) || !Array.isArray(controlTransfers)) {
    throw new Error("Workspace succession scope authority is invalid")
  }
  meshRustRuntime().state.validateScopeAuthority(value, Date.now())
  return { ...value, genesis, grants, grantIssuers, revocations, controlTransfers }
}

async function currentFrontier(workspaceId: string, proposed: readonly string[]) {
  const admission = await readWorkspaceAdmission(workspaceId)
  const heads = [...proposed].sort()
  return !!admission && [...admission.heads].sort().join() === heads.join() && coversStoredWorkspaceFrontier(workspaceId, heads)
}

/** Admit a signed ownership exchange before acknowledging it or retiring the sender. */
export async function commitWorkspaceOwnership(input: { workspaceId: string; source: string; profile: LocalProfile;
  proposal: WorkspaceOwnershipExchange; assertActive(): void; ensureCurrent(): Promise<void> }) {
  const { workspaceId, source, profile, assertActive, ensureCurrent } = input
  const proposal = ownershipTransferReceipt(input.proposal, workspaceId, source, input.proposal.transfer.payload.toOwnerPersonId)
  if (profile.identity.personId !== source && profile.identity.personId !== proposal.transfer.payload.toOwnerPersonId) {
    throw new Error("Workspace ownership exchange does not include this identity")
  }
  await ensureCurrent()
  const committed = await withWorkspaceMutation(workspaceId, async () => {
    const basis = await readOwnershipBasis(workspaceId, assertActive, "ownership")
    const { previous, credential } = basis
    const already = meshCatalog(credential).ownershipTransfers?.some(record => record.signature === proposal.transfer.signature)
    if (already && credential.ownerPersonId === proposal.transfer.payload.toOwnerPersonId &&
        credential.ownerPublicKey === proposal.transfer.payload.toOwnerPublicKey) return false
    if (credential.ownerPersonId !== source || !await currentFrontier(workspaceId, proposal.transfer.payload.workspaceHeads)) {
      throw new Error("Workspace ownership frontier or current owner changed")
    }
    const plan = planOwnershipMerge(credential, [proposal.transfer])
    if (plan.conflicted || plan.steps.length !== 1 || plan.steps[0]?.record.signature !== proposal.transfer.signature) {
      throw new Error("Workspace ownership proposal is not the next verified transition")
    }
    const adopted = await applyOwnershipSteps(peerStore, credential, plan, profile.identity.personId)
    if (previous.scopeAuthoritySnapshot && !proposal.scopeAuthoritySnapshot) throw new Error("Workspace ownership scope authority is unavailable")
    const scope = preflightScopeAuthoritySnapshot(workspaceId, previous.scopeAuthoritySnapshot, adopted.credential, plan, proposal.scopeAuthoritySnapshot)
    const next = { ...adopted.credential, ...(scope ? { scopeAuthoritySnapshot: scope } : {}) }
    await commitOwnershipChange(basis, next, profile, proposal.transfer.signature)
    return true
  })
  if (committed) await resumePendingWorkspaceAuthority(workspaceId, profile, assertActive)
}

/** Commit the SDK-verified claim through the same revision and projection fence as transfer. */
export async function commitWorkspaceSuccession(input: { workspaceId: string; source: string; profile: LocalProfile;
  proposal: WorkspaceSuccessionExchange; runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>;
  assertActive(): void; ensureCurrent(): Promise<void> }) {
  const { workspaceId, source, profile, proposal, runtime, assertActive, ensureCurrent } = input
  if (proposal.claim.payload.workspaceId !== workspaceId || proposal.claim.payload.toOwnerPersonId !== source) {
    throw new Error("Workspace succession claim has a different scope")
  }
  await ensureCurrent()
  const authority = await runtime.currentAuthority()
  const committed = await withWorkspaceMutation(workspaceId, async () => {
    const basis = await readOwnershipBasis(workspaceId, assertActive, "succession")
    const { previous, credential } = basis
    if (authority.successionClaims.some(record => canonicalAuthorityJson(record) === canonicalAuthorityJson(proposal.claim)) &&
        credential.ownerPersonId === proposal.claim.payload.toOwnerPersonId) return false
    if (authority.currentOwner.personId !== credential.ownerPersonId || authority.currentEpoch !== credential.epoch) {
      throw new Error("Workspace succession authority changed")
    }
    const claim = proposal.claim
    if (!await currentFrontier(workspaceId, claim.payload.workspaceHeads)) {
      throw new Error("Workspace succession frontier changed")
    }
    if (previous.scopeAuthoritySnapshot && !proposal.scopeAuthoritySnapshot) throw new Error("Workspace succession scope authority is unavailable")
    const planned = meshRustRuntime().state.planOwnershipAdoption({ credential, peers: await peerStore.listPeers(workspaceId),
      localPersonId: profile.identity.personId, verifiedCurrentOwnerEpoch: authority.currentEpoch,
      transition: { kind: "succession", record: claim, claims: [...authority.successionClaims, claim] } }) as { credential: typeof credential }
    const next = { ...planned.credential, ...(proposal.scopeAuthoritySnapshot ? { scopeAuthoritySnapshot: verifiedScope(proposal.scopeAuthoritySnapshot) } : {}) }
    await commitOwnershipChange(basis, next, profile, claim.signature)
    return true
  })
  if (committed) await resumePendingWorkspaceAuthority(workspaceId, profile, assertActive)
}

async function readOwnershipBasis(workspaceId: string, assertActive: () => void, kind: "ownership" | "succession") {
  assertActive()
  await assertPeerAuthorityCurrent(workspaceId)
  const [current, previous, credential] = await Promise.all([readWorkspaceRevisionRecord(workspaceId),
    peerStore.getWorkspaceAuthority(workspaceId), peerStore.getWorkspaceCredential(workspaceId)])
  if (!current?.workspaceEngine || !previous || !credential) throw new Error(`Workspace ${kind} authority is unavailable`)
  return { current, previous, credential, workspaceId, assertActive, kind, checkpoint: current.workspaceEngine }
}

async function commitOwnershipChange(basis: Awaited<ReturnType<typeof readOwnershipBasis>>, next: WorkspaceMeshCredential,
  profile: LocalProfile, signature: string) {
  const { workspaceId, current, previous, assertActive, kind, checkpoint } = basis
  const projected = authorityFromCredential(next)
  const verified = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId },
    { authority: projected, invalid: false })
  const result = await refreshWorkspaceEngineAuthority({ id: workspaceId, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId },
    profile, checkpoint, { verified, accessEpoch: (next.localGrant as { payload?: { accessEpoch?: number } } | undefined)?.payload?.accessEpoch })
  if (!result) throw new Error(`Workspace ${kind} transition was not admitted`)
  assertActive()
  const intent = { id: signature, personId: profile.identity.personId, previous, projected, access: "active" as const }
  const resultCommit = await commitWorkspaceAuthority(await openWorkspaceJournal(), workspaceId, current.revision,
    intent, result.checkpoint, result.projection, assertActive, checkStorageFailureHook)
  if (!resultCommit.updated) throw new Error(kind === "ownership" ? "Workspace changed while transferring ownership" : "Workspace changed while claiming succession")
}
