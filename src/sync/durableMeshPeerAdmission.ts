import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import { defaultProofStore, createWorkspaceGrant } from "../domain/proofs"
import { adaptVerifiedWorkspaceAdvertisement } from "@meta-uber/mesh-replication/protocol"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { isDeviceRevoked, isGrantRevoked, ownerAuthorities } from "./durableMeshBase"
import { verifyWorkspaceMemberBundle, type WorkspaceMemberBundle, type WorkspaceMemberGrant } from "./meshRecords"
import { type PeerStore, type WorkspaceMeshCredential, type WorkspacePeerRecord } from "./peerStore"
import { defaultStorage, isWorkspaceAuthorityMutation, type WorkspaceAuthorityMutationContext } from "../storage"
import { readWorkspaceParticipantRenewal, nextWorkspaceAccessEpoch } from "./workspaceParticipants"
import { workspaceOwnerSigningContext } from "./workspaceOwnerSigning"
import { uniqueCertificates } from "./durableMeshBase"

type PeerAdmissionTrace = <T>(phase: string, detail: Record<string, unknown>, operation: () => T | Promise<T>) => Promise<T>
type PeerAdmissionContext = {
  store: PeerStore
  getProfile: () => Promise<{ identity: { personId: string } }>
  trace: PeerAdmissionTrace
  authorityContext: WorkspaceAuthorityMutationContext
}

function peerAuthorizationChanged(previous: Awaited<ReturnType<PeerStore["getPeer"]>>,
  record: { role: string; revokedAt: string | null }, incomingGrant: WorkspaceMemberGrant | undefined): boolean {
  const previousGrant = (previous?.advertisement as WorkspaceMemberBundle | undefined)?.grant
  // Both missing and null mean active; SDK route normalization can omit that marker.
  return !previous || previous.role !== record.role || (previous.revokedAt ?? null) !== record.revokedAt ||
    canonicalizeJson(previousGrant ?? null) !== canonicalizeJson(incomingGrant ?? null)
}

function assertPeerAdmissionContext(workspaceId: string, context: PeerAdmissionContext): void {
  if (!isWorkspaceAuthorityMutation(context.authorityContext, workspaceId, defaultStorage)) {
    throw new Error("Workspace authority mutation context changed or belongs to another workspace")
  }
}

/** One fenced participant update carries the new signed grant to every retained device. */
export async function persistWorkspaceParticipantGrant(credential: WorkspaceMeshCredential, peers: WorkspacePeerRecord[],
  grant: WorkspaceGrant, context: PeerAdmissionContext): Promise<void> {
  assertPeerAdmissionContext(credential.workspaceId, context)
  await context.authorityContext.write(() => defaultProofStore.putGrant(grant.payload.grantId, grant))
  await context.authorityContext.write(() => context.store.putWorkspaceCredential(credential))
  for (const peer of peers) {
    const raw = { ...peer.advertisement as WorkspaceMemberBundle, grant,
      ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[] }
    await persistVerifiedPeerBundle({ credential, raw, context })
  }
}

/** An explicit owner command replaces ambiguous same-role grants, never deciding between different roles. */
export async function renewWorkspaceParticipantAccess(workspaceId: string, personId: string, profile: LocalProfile,
  context: PeerAdmissionContext): Promise<void> {
  assertPeerAdmissionContext(workspaceId, context)
  const credential = await context.store.getWorkspaceCredential(workspaceId)
  const membership = await readWorkspaceParticipantRenewal(workspaceId, personId)
  const peers = (await context.store.listPeers(workspaceId)).filter(peer => peer.personId === personId && !peer.revokedAt && peer.advertisement)
  if (!credential || !membership || !peers.length) throw new Error("A verified current participant role is required to refresh access")
  credential.ownerCertificates = uniqueCertificates(profile, [...credential.ownerCertificates as DeviceCertificate[], ...await defaultProofStore.listCertificates()])
  const accessEpoch = await nextWorkspaceAccessEpoch(workspaceId, context.store)
  if (accessEpoch <= membership.accessEpoch) throw new Error("Workspace access history changed; retry required")
  const signing = await workspaceOwnerSigningContext(profile, workspaceId, "workspace-grant",
    { personId, role: membership.role, accessEpoch }, async () =>
      await context.store.getWorkspaceAuthority(workspaceId) ?? await context.store.getWorkspaceCredential(workspaceId))
  const grant = await createWorkspaceGrant(profile, workspaceId, personId, membership.role, accessEpoch, signing)
  await persistWorkspaceParticipantGrant(credential, peers, grant, context)
}

async function verifyPeerBundle(credential: WorkspaceMeshCredential, raw: WorkspaceMemberBundle, previous: Awaited<ReturnType<PeerStore["getPeer"]>>,
  trace: PeerAdmissionTrace, allowStaleRoute = false): Promise<{ bundle: WorkspaceMemberBundle; verified: Awaited<ReturnType<typeof verifyWorkspaceMemberBundle>> }> {
  const selected = await trace("peer.grant.plan", {}, () => meshRustRuntime().state.planMemberGrant({
    kind: "prefer", previous: previous?.advertisement ?? null, incoming: raw,
  }))
  const bundle = selected.bundle as WorkspaceMemberBundle
  const verified = await trace("peer.bundle.verify", {}, () => verifyWorkspaceMemberBundle(bundle, {
    workspaceId: credential.workspaceId,
    ownerPersonId: credential.ownerPersonId,
    ownerPublicKey: credential.ownerPublicKey,
    ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
    ownerHistory: ownerAuthorities(credential).slice(1),
    allowStaleRoute,
  }))
  return { bundle, verified }
}

async function persistPeerLocalCredential(local: { credential?: unknown },
  context: PeerAdmissionContext, trace: PeerAdmissionTrace): Promise<void> {
  if (!local.credential) return
  await context.authorityContext.write(() => trace("peer.local-credential.persist", {},
    () => context.store.putWorkspaceCredential(local.credential as WorkspaceMeshCredential)))
}

/** Verify and persist one gossip member while the workspace authority fence is held. */
export async function persistVerifiedPeerBundle(input: {
  credential: WorkspaceMeshCredential
  raw: WorkspaceMemberBundle
  batch?: { index: number; total: number }
  allowStaleRoute?: boolean
  context: PeerAdmissionContext
}): Promise<void> {
  let { credential, raw } = input
  const { context } = input
  assertPeerAdmissionContext(credential.workspaceId, context)
  const peer = { personId: raw.advertisement.payload.personId.slice(0, 8), deviceId: raw.advertisement.payload.deviceId.slice(0, 8),
    ...(input.batch ? { bundleIndex: input.batch.index, bundleCount: input.batch.total } : {}) }
  const trace: PeerAdmissionTrace = (name, detail, operation) => context.trace(name, { ...peer, ...detail }, operation)
  const persist = <T>(operation: () => Promise<T>) => context.authorityContext.write(operation)
  credential = await trace("peer.credential.read", {}, () => context.store.getWorkspaceCredential(credential.workspaceId)) ?? credential
  const previous = await trace("peer.previous.read", {}, () => context.store.getPeer(credential.workspaceId, raw.advertisement.payload.deviceId))
  const planned = await verifyPeerBundle(credential, raw, previous, trace, input.allowStaleRoute)
  raw = planned.bundle
  const { verified } = planned
  const ownerCertificates = await trace("peer.certificates.merge", {}, () => [...new Map([
    ...credential.ownerCertificates as DeviceCertificate[], ...(verified.ownerCertificates ?? []),
  ].map(certificate => [certificate.signature, certificate])).values()])
  if (ownerCertificates.length > credential.ownerCertificates.length) {
    await persist(() => trace("peer.certificates.persist", {}, () => context.store.putWorkspaceCredential({ ...credential,
      ownerCertificates, updatedAt: new Date().toISOString() })))
  }
  const payload = verified.advertisement.payload
  if (await trace("peer.device-revocation.check", {}, () => isDeviceRevoked(credential, payload.personId, payload.deviceId))) {
    throw new Error("Device access revoked")
  }
  const route = await trace("peer.route.adapt", {}, () => adaptVerifiedWorkspaceAdvertisement(verified.advertisement))
  if (await trace("peer.grant-revocation.check", {}, () => isGrantRevoked(credential, payload.personId, raw.grant as WorkspaceGrant | undefined))) {
    throw new Error("Workspace member is revoked")
  }
  if (raw.grant) {
    const grant = raw.grant as WorkspaceGrant
    const saved = await defaultProofStore.getGrant(grant.payload.grantId)
    if (canonicalizeJson(saved) !== canonicalizeJson(grant)) {
      await persist(() => trace("peer.grant.persist", {}, () => defaultProofStore.putGrant(grant.payload.grantId, grant)))
    }
  }
  const profile = await trace("peer.profile.read", {}, () => context.getProfile())
  const local = await trace("peer.local-grant.plan", {}, () => meshRustRuntime().state.planMemberGrant({
    kind: "persistLocal", credential, localPersonId: profile.identity.personId, grant: raw.grant ?? null,
    ownerCertificates, updatedAt: new Date().toISOString(),
  }))
  await persistPeerLocalCredential(local, context, trace)
  const record = await trace("peer.record.build", {}, () => ({
    workspaceId: route.scopeId, personId: route.personId, deviceId: route.deviceId, instanceId: route.instanceId,
    endpoint: route.endpoint, transportSecret: credential.transportSecret, role: verified.role, lastSeen: route.issuedAt,
    revokedAt: null, advertisement: raw,
  }))
  const authorizationChanged = peerAuthorizationChanged(previous, record, raw.grant)
  const upsert = () => trace("peer.upsert", {}, () => context.store.upsertPeer(record))
  if (authorizationChanged) await persist(upsert)
  else await upsert()
}

export async function pruneInvalidStoredPeers(store: PeerStore, credential: WorkspaceMeshCredential, localDeviceId: string,
  clearRouteReconnects: (scope: string) => void) {
  for (const peer of await store.listPeers(credential.workspaceId)) {
    if (peer.deviceId === localDeviceId || peer.revokedAt || !peer.advertisement) continue
    try {
      await verifyWorkspaceMemberBundle(peer.advertisement, {
        workspaceId: credential.workspaceId, ownerPersonId: credential.ownerPersonId,
        ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
        ownerHistory: ownerAuthorities(credential).slice(1),
        allowStaleRoute: true,
      })
    } catch {
      await defaultStorage.withWorkspaceAuthorityMutation(credential.workspaceId,
        context => context.write(() => store.removePeer(credential.workspaceId, peer.deviceId)))
      clearRouteReconnects(`${credential.workspaceId}:${peer.deviceId}:`)
    }
  }
}
