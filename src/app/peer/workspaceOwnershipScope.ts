import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"

import { canonicalizeJson, type LocalProfile } from "../../domain/identity"
import { signWithContext } from "../../domain/signingContext"
import { workspaceOwnerSigningContext } from "./workspaceOwnerSigning"
import { meshRecordSigning } from "./meshRecordSigning"
import type { DeviceCertificate } from "../../domain/model"
import type { WorkspaceOwnershipTransfer, WorkspaceSuccessionClaim } from "./meshRecords"
import type { WorkspaceOwnershipExchange } from "@meta-uber/mesh-workspace"
import { createWorkspaceOwnershipTransfer } from "./meshRecords"
import { defaultStorage } from "../../storage"
import type { WorkspaceAuthorityRecord, PeerStore, WorkspaceMeshCredential } from "./peerStore"
import { ownerAuthorities, ownershipTransfers, revocations, revokedPersonIds, successionClaims, successionPolicy,
  successionVotes, type MeshExport, type ScopeAuthoritySnapshot } from "./workspaceConnectionState"

type OwnershipMergePlan = {
  conflicted: boolean
  accepted: WorkspaceOwnershipTransfer[]
  steps: Array<{ record: WorkspaceOwnershipTransfer; accepted: WorkspaceOwnershipTransfer[]; previousOwnerEpoch: number }>
  persistCatalog: boolean
}

function scopeSnapshotThroughEpoch(snapshot: ScopeAuthoritySnapshot, controlEpoch: number): ScopeAuthoritySnapshot {
  const grants = snapshot.grants.filter(record => (record as { payload: { controlEpoch: number } }).payload.controlEpoch <= controlEpoch)
  const grantIds = new Set(grants.map(record => (record as { payload: { grantId: string } }).payload.grantId))
  return {
    ...snapshot,
    grants,
    grantIssuers: snapshot.grantIssuers.filter(record => grantIds.has((record as { grantId: string }).grantId)),
    revocations: snapshot.revocations.filter(record =>
      (record as { payload: { controlEpoch: number } }).payload.controlEpoch <= controlEpoch),
    controlTransfers: snapshot.controlTransfers.filter(record => {
      const fromEpoch = (record as { payload?: { fromControlEpoch?: number } }).payload?.fromControlEpoch
      return fromEpoch !== undefined && fromEpoch < controlEpoch
    }),
    successionTransfers: (snapshot.successionTransfers ?? []).filter(record => record.fromControlEpoch < controlEpoch),
  }
}

export function planOwnershipMerge(credential: WorkspaceMeshCredential, incoming: WorkspaceOwnershipTransfer[]): OwnershipMergePlan {
  return meshRustRuntime().state.planOwnershipMerge({ workspaceId: credential.workspaceId,
    currentOwner: { personId: credential.ownerPersonId, publicKey: credential.ownerPublicKey, certificates: credential.ownerCertificates },
    ownerHistory: ownerAuthorities(credential).slice(1),
    ownerEpoch: Math.max(1, ...[...ownershipTransfers(credential), ...successionClaims(credential)]
      .filter(record => record.payload.toOwnerPersonId === credential.ownerPersonId).map(record => record.payload.epoch)),
    current: ownershipTransfers(credential), incoming, revokedPeople: [...revokedPersonIds(credential)], nowMs: Date.now(),
  }) as OwnershipMergePlan
}

export async function applyOwnershipSteps(store: PeerStore, credential: WorkspaceMeshCredential, plan: OwnershipMergePlan,
  localPersonId: string) {
  let plannedCredential = credential
  let plannedPeers = await store.listPeers(credential.workspaceId)
  for (const step of plan.steps) {
    const adoption = meshRustRuntime().state.planOwnershipAdoption({ credential: plannedCredential,
      peers: plannedPeers, localPersonId, verifiedCurrentOwnerEpoch: step.previousOwnerEpoch,
      transition: { kind: "transfer", record: step.record, accepted: step.accepted } }) as {
        credential: WorkspaceMeshCredential; peers: Awaited<ReturnType<PeerStore["listPeers"]>>
      }
    plannedCredential = adoption.credential
    plannedPeers = adoption.peers
  }
  return { credential: plannedCredential, peers: plannedPeers }
}

function planIncomingSuccession(workspaceId: string, credential: WorkspaceMeshCredential,
  incomingCatalog: Pick<MeshExport, "successionPolicy" | "successionVotes" | "successionClaims" | "revocations">) {
  const state = meshRustRuntime().state
  const authorities = ownerAuthorities(credential)
  const incomingRevocations = (incomingCatalog.revocations ?? []).filter(record => {
    const authority = authorities.find(owner => owner.personId === record.payload.ownerPersonId)
    if (!authority) return false
    try {
      state.verifyWorkspaceRevocation(record, workspaceId, authority, Date.now())
      return true
    } catch { return false }
  })
  const combinedRevocations = [...revocations(credential), ...incomingRevocations]
  const revokedPeople = new Set([...revokedPersonIds(credential), ...incomingRevocations.map(record => record.payload.personId)])
  return meshRustRuntime().state.planSuccessionMerge({ workspaceId,
    owner: { personId: credential.ownerPersonId, publicKey: credential.ownerPublicKey, certificates: credential.ownerCertificates },
    ownerHistory: ownerAuthorities(credential), epoch: credential.epoch,
    currentPolicy: successionPolicy(credential) ?? null, currentVotes: successionVotes(credential),
    currentClaims: successionClaims(credential), incomingPolicy: incomingCatalog.successionPolicy ?? null,
    incomingVotes: incomingCatalog.successionVotes ?? [], incomingClaims: incomingCatalog.successionClaims ?? [],
    revokedPeople: [...revokedPeople], revokedBeforeEpoch: [...new Set(combinedRevocations
      .filter(record => record.payload.epoch < credential.epoch).map(record => record.payload.personId))],
  }, Date.now()) as { transitions: WorkspaceSuccessionClaim[] }
}

function requireScopeSuccessionBridges(snapshot: ScopeAuthoritySnapshot, claims: WorkspaceSuccessionClaim[]) {
  for (const claim of claims) {
    if (!(snapshot.successionTransfers ?? []).some(transfer => transfer.claim.signature === claim.signature))
      throw new Error("Scope authority snapshot is missing an accepted succession transfer")
  }
}

export function preflightScopeAuthoritySnapshot(workspaceId: string, existingSnapshot: ScopeAuthoritySnapshot | undefined,
  plannedCredential: WorkspaceMeshCredential, ownershipPlan: OwnershipMergePlan, incoming: ScopeAuthoritySnapshot | undefined) {
  if (!incoming) return
  const snapshot = meshRustRuntime().state.mergeScopeAuthoritySnapshots(
    existingSnapshot ?? null, incoming, Date.now()) as ScopeAuthoritySnapshot
  planOwnershipScopeSnapshot(snapshot, existingSnapshot, ownershipPlan, plannedCredential)
  const successionPlan = planIncomingSuccession(workspaceId, plannedCredential, { revocations: [], successionVotes: [], successionClaims: [] })
  requireScopeSuccessionBridges(snapshot, successionPlan.transitions)
  const scope = meshRustRuntime().state.validateScopeAuthority(snapshot, Date.now()) as {
    scopeId: string; controller: { personId: string; publicKey: string }
  }
  if (scope.scopeId !== workspaceId) throw new Error("Scope authority snapshot belongs to another workspace")
  const succession = successionPlan.transitions.at(-1)?.payload
  const transfer = ownershipPlan.steps.at(-1)?.record.payload
  const owner = succession ? { personId: succession.toOwnerPersonId, publicKey: succession.toOwnerPublicKey }
    : transfer ? { personId: transfer.toOwnerPersonId, publicKey: transfer.toOwnerPublicKey }
      : { personId: plannedCredential.ownerPersonId, publicKey: plannedCredential.ownerPublicKey }
  if (scope.controller.personId !== owner.personId || scope.controller.publicKey !== owner.publicKey)
    throw new Error("Scope authority snapshot does not match the planned workspace owner")
  return snapshot
}

function planOwnershipScopeSnapshot(snapshot: ScopeAuthoritySnapshot, existingSnapshot: ScopeAuthoritySnapshot | undefined,
  ownershipPlan: OwnershipMergePlan, credential: WorkspaceMeshCredential) {
  const initialScope = existingSnapshot
    ? meshRustRuntime().state.validateScopeAuthority(existingSnapshot, Date.now()) as { controlEpoch: number }
    : { controlEpoch: ((snapshot.genesis as { payload?: { controlEpoch?: number } }).payload?.controlEpoch ?? 1) }
  const staged = scopeSnapshotThroughEpoch(snapshot, initialScope.controlEpoch + ownershipPlan.steps.length)
  const authority = meshRustRuntime().state.validateScopeAuthority(staged, Date.now()) as {
    controller: { personId: string; publicKey: string }
  }
  if (authority.controller.personId !== credential.ownerPersonId || authority.controller.publicKey !== credential.ownerPublicKey)
    throw new Error("Scope authority snapshot does not match the planned workspace owner")
}

export async function createOwnershipProposal(profile: LocalProfile, workspaceId: string,
  target: { payload: { personId: string }; publicKey: string; certificates: DeviceCertificate[] }, credential: WorkspaceMeshCredential,
  store: PeerStore, heads: string[]) {
  const transfer = await createWorkspaceOwnershipTransfer(profile, workspaceId, {
    personId: target.payload.personId, publicKey: target.publicKey, certificates: target.certificates,
  }, heads, credential.epoch + 1, new Date().toISOString(), await meshRecordSigning(profile, credential, { kind: "owner" }, store))
  const snapshot = (await store.getWorkspaceAuthority(workspaceId))?.scopeAuthoritySnapshot
  if (!snapshot) return { transfer, scopeAuthoritySnapshot: undefined }
  const payload = meshRustRuntime().state.createScopeControlTransferPayload({ snapshot,
    toController: { personId: target.payload.personId, publicKey: target.publicKey, certificates: target.certificates } }, Date.now()) as { kind: string }
  const context = await workspaceOwnerSigningContext(profile, workspaceId, payload.kind, {}, async () =>
    await store.getWorkspaceAuthority(workspaceId) ?? await store.getWorkspaceCredential(workspaceId), "scopeId")
  const controlTransfer = await signWithContext(context, payload)
  const scopeAuthoritySnapshot = { ...snapshot, controlTransfers: [...snapshot.controlTransfers, controlTransfer] }
  meshRustRuntime().state.validateScopeAuthority(scopeAuthoritySnapshot, Date.now())
  return { transfer, scopeAuthoritySnapshot }
}

export async function recoverScopeAuthority(store: PeerStore, workspaceId: string, snapshots: unknown[],
  ensureCurrent: () => void = () => {}): Promise<WorkspaceAuthorityRecord | undefined> {
  return defaultStorage.withWorkspaceAuthorityMutation(workspaceId, async context => {
    const current = await store.getWorkspaceAuthority(workspaceId)
    const authority = meshRustRuntime().state.planWorkspaceAuthorityRecovery({ workspaceId, current, snapshots,
      updatedAt: current?.updatedAt ?? new Date().toISOString() }, Date.now()) as WorkspaceAuthorityRecord | null
    ensureCurrent()
    if (authority && canonicalizeJson(authority) !== canonicalizeJson(current)) {
      await context.write(() => { ensureCurrent(); return store.putWorkspaceAuthority(authority) })
    }
    return authority ?? current ?? undefined
  })
}

export function ownershipTransferReceipt(proposal: WorkspaceOwnershipExchange, workspaceId: string, remotePersonId: string, recipient: string) {
  const { transfer, scopeAuthoritySnapshot } = proposal
  if (typeof transfer?.signature !== "string" ||
      transfer.payload?.workspaceId !== workspaceId || transfer.payload.fromOwnerPersonId !== remotePersonId ||
      transfer.payload.toOwnerPersonId !== recipient ||
      !Array.isArray(transfer.payload.workspaceHeads) || !transfer.payload.workspaceHeads.length ||
      transfer.payload.workspaceHeads.length > 256 ||
      transfer.payload.workspaceHeads.some(head => typeof head !== "string" || !head)) {
    throw new Error("Invalid workspace ownership transfer")
  }
  return { transfer, scopeAuthoritySnapshot: scopeAuthoritySnapshot as ScopeAuthoritySnapshot | undefined }
}
