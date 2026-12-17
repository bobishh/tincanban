import type { WorkspaceOwnershipExchange, WorkspaceSuccessionExchange, WorkspaceSuccessionSummary, WorkspaceGrant as MeshGrant } from "@meta-uber/mesh-workspace"
import { BrowserWorkspaceRuntime, readWorkspacePeerOrPairing, workspacePeerCapabilities, workspacePayloadCapability } from "@meta-uber/mesh-workspace"
import { readInvitationAuthority, type InvitationAuthorityPlan, type WorkspaceMemberBundle, type WorkspacePayloadPeer } from "@meta-uber/mesh-workspace"
import type { WorkspaceJoinInvitation } from "@meta-uber/mesh-pairing"
import { decodePairingFrame, encodePairingFrame, inspectPairingFrame } from "@meta-uber/mesh-pairing"
import { canonicalizeJson, sha256Base64Url, type LocalProfile } from "../domain/identity"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import { defaultStorage } from "../storage"
import type { MeshWorkspaceEnvelope } from "../app/peer/workspaceConnectionState"
import { authorityFromCredential, peerStore, type WorkspaceMeshCredential } from "../app/peer/peerStore"
import { defaultProofStore } from "../domain/proofs"
import { withWorkspaceMutation } from "../workspaceMutation"
import { readWorkspaceAdmission, readWorkspaceRevisionRecord } from "../storageJournal"
import { assertPeerAuthorityCurrent, peerAdmissionKey } from "../app/peer/workspacePeerAuthorityFence"
import { connectWorkspaceBlob, createWorkspacePeerBlobAccess } from "../app/peer/workspacePeerBlobAccess"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import type { InvitationCommitPort } from "../app/peer/workspaceInvitationInstall"
import { dialWorkspacePeer, withWorkspacePeerConnection, type SyncConnection, type SyncNode } from "../app/peer/transport"
import { awaitEnrollmentHandoffConfirmation, enrollmentRejection } from "../app/identity/enrollmentAcknowledgement"
import { workspaceChatPayloads, type WorkspaceChatStore } from "../app/peer/workspacePeerMetadata"

type InvitationIssuer = Pick<WorkspaceJoinInvitation, "issuerEndpoint" | "issuerDeviceId">
type PeerPayload = Pick<Parameters<typeof openBrowserWorkspaceEngine>[0], "readPeerPayload" | "sendPeerPayload" | "receivePeerPayload">

function capabilities(payload?: PeerPayload) {
  return payload ? [...workspacePeerCapabilities, workspacePayloadCapability] : workspacePeerCapabilities
}

export function invitationIssuerPeer(envelope: MeshWorkspaceEnvelope, invite: InvitationIssuer) {
  const peer = envelope.peers.find(bundle => bundle.advertisement.payload.deviceId === invite.issuerDeviceId &&
    bundle.advertisement.payload.endpoint === invite.issuerEndpoint)
  if (!peer) throw new Error("The invitation issuer has no signed workspace route.")
  return peer
}

/** Commit the signed engine authority before publishing its recoverable catalog projection. */
export function createInvitationCommitPort(input: { profile: LocalProfile; envelopes: MeshWorkspaceEnvelope[];
  advertisements: WorkspaceMemberBundle[]; assertActive(): void }): InvitationCommitPort {
  const bases = new Map<string, { revision: string | null; admission?: string; previousCredential: WorkspaceMeshCredential | null; previousAuthority: unknown | null }>()
  return {
    read: workspaceId => withWorkspaceMutation(workspaceId, async () => {
      input.assertActive()
      const [admission, previousCredential, previousAuthority, peers] = await Promise.all([
        readWorkspaceAdmission(workspaceId), peerStore.getWorkspaceCredential(workspaceId),
        peerStore.getWorkspaceAuthority(workspaceId), peerStore.listPeers(workspaceId),
      ])
      const revision = admission?.revision ?? await defaultStorage.readWorkspaceRevision(workspaceId) ?? null
      input.assertActive()
      bases.set(workspaceId, structuredClone({ revision, admission: peerAdmissionKey(admission), previousCredential, previousAuthority }))
      return { revision, previousCredential, previousAuthority, peers }
    }),
    async commit(workspaceId, revision, plan) {
      input.assertActive()
      const basis = bases.get(workspaceId), verified = readInvitationAuthority(plan)
      const envelope = input.envelopes.find(item => item.workspaceId === workspaceId)
      const advertisement = input.advertisements.find(item => item.advertisement.payload.workspaceId === workspaceId)
      if (!basis || basis.revision !== revision || !envelope || !advertisement) throw new Error("Invitation workspace context changed")
      const credential = verified.credential as WorkspaceMeshCredential
      const grant = credential.localGrant as WorkspaceGrant | undefined
      const peer = { ...advertisement, ...(grant ? { grant, ownerPublicKey: credential.ownerPublicKey,
        ownerCertificates: credential.ownerCertificates as DeviceCertificate[] } : {}) }
      try {
        await openInvitationReplica({ envelope, profile: input.profile, peer, restore: true,
          invitationAuthority: plan, invitationRevision: revision, invitationAdmission: basis.admission, assertActive: input.assertActive })
      } catch (error) {
        if (error instanceof Error && /authority changed during invitation/i.test(error.message)) return "stale"
        throw error
      }
      return withWorkspaceMutation(workspaceId, async () => {
        input.assertActive()
        const checkpoint = await readWorkspaceRevisionRecord(workspaceId)
        const expected = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: credential.genesisOwnerPersonId ?? envelope.ownerPersonId },
          { authority: authorityFromCredential(credential), invalid: false })
        if (!checkpoint?.workspaceEngine || checkpoint.workspaceEngine.authorityFingerprint !== expected.fingerprint) return "stale"
        const [current, authority] = await Promise.all([peerStore.getWorkspaceCredential(workspaceId), peerStore.getWorkspaceAuthority(workspaceId)])
        const actual = current && await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: credential.genesisOwnerPersonId ?? envelope.ownerPersonId },
          { authority: authorityFromCredential(current), invalid: false })
        if (actual?.fingerprint === expected.fingerprint) {
          if (grant && canonicalizeJson(await defaultProofStore.getGrant(grant.payload.grantId)) !== canonicalizeJson(grant)) {
            await defaultProofStore.putGrant(grant.payload.grantId, grant)
          }
          input.assertActive()
          return "unchanged"
        }
        if (canonicalizeJson(current) !== canonicalizeJson(basis.previousCredential) ||
            canonicalizeJson(authority) !== canonicalizeJson(basis.previousAuthority)) return "stale"
        await peerStore.putWorkspaceCredential(credential)
        if (grant) await defaultProofStore.putGrant(grant.payload.grantId, grant)
        input.assertActive()
        return "committed"
      })
    },
  }
}

export async function openInvitationReplica(input: {
  envelope: MeshWorkspaceEnvelope
  profile: LocalProfile
  peer: WorkspaceMemberBundle
  connect?(endpoint: string): Promise<SyncConnection>
  connectBlob?(endpoint: string): Promise<SyncConnection>
  connectArchive?(endpoint: string): Promise<SyncConnection>
  withPeerConnection?<T>(endpoint: string, run: (connection: SyncConnection) => Promise<T>): Promise<T>
  onPeerAccessNotice?(notice: unknown): Promise<void>
  onDeparted?(workspace: string, peer: WorkspaceMemberBundle): Promise<void>
  onPeerContact?(peer: WorkspacePayloadPeer): void
  onError?(error: unknown): void
  onPeerOwnership?(source: string, proposal: WorkspaceOwnershipExchange, ensureCurrent: () => Promise<void>): Promise<void>
  onPeerSuccession?(source: string, proposal: WorkspaceSuccessionExchange, ensureCurrent: () => Promise<void>): Promise<void>
  onGrantUpdated?(update: { previous: MeshGrant; grant: MeshGrant }): Promise<void>
  onSuccessionChanged?(summary: WorkspaceSuccessionSummary | null): void
  assertActive(): void
  payload?: PeerPayload
  restore?: boolean
  invitationAuthority?: InvitationAuthorityPlan
  invitationRevision?: string | null
  invitationAdmission?: string
}) {
  const { envelope, profile, peer, connect, withPeerConnection, onPeerAccessNotice, onPeerContact, onPeerOwnership, onPeerSuccession, onGrantUpdated, onSuccessionChanged, onError, assertActive, payload, restore, invitationAuthority, invitationRevision } = input
  const workspace = envelope.workspaceId
  const peerBlobs = input.connectBlob && createWorkspacePeerBlobAccess(profile, workspace, async () => {
    assertActive()
    await assertPeerAuthorityCurrent(workspace)
    const admission = await readWorkspaceAdmission(workspace)
    if (!admission) throw new Error("Workspace access changed or is pending")
    return `${admission.revision}:${admission.authorityFingerprint}`
  }, input.connectBlob)
  const credential = invitationAuthority ? readInvitationAuthority(invitationAuthority).credential : await peerStore.getWorkspaceCredential(workspace)
  if (invitationAuthority && (!credential || credential.workspaceId !== workspace || credential.ownerPersonId !== envelope.ownerPersonId ||
      credential.ownerPublicKey !== envelope.ownerPublicKey)) throw new Error("Invitation authority changed after verification")
  const runtime = await openBrowserWorkspaceEngine({
    ...payload, peerBlobs, connectArchive: input.connectArchive,
    async servePeerArchive(_device, frame, stream): Promise<void> {
      const { servePeerArchiveObject } = await import("@meta-uber/mesh-workspace")
      const { readPeerHistoryRecoveryObject } = await import("../recovery/workspacePeerHistoryRecoveryObjects")
      await servePeerArchiveObject(workspace, await runtime!.historyLineage(), frame,
        (baseline, object) => readPeerHistoryRecoveryObject(profile.identity.personId, workspace, baseline, object, assertActive), stream)
    },
    async onEffect(effect) {
      if (effect.type === "departed") await input.onDeparted?.(workspace, peer)
      return undefined
    },
    workspace, profile, restore, invitationAuthority, invitationRevision, invitationAdmission: input.invitationAdmission,
    genesisOwner: (credential as { genesisOwnerPersonId?: string } | undefined)?.genesisOwnerPersonId ?? envelope.ownerPersonId,
    accessEpoch: peer.grant?.payload.accessEpoch,
    archiveAuthority: invitationAuthority ? (credential as { scopeAuthoritySnapshot?: unknown }).scopeAuthoritySnapshot : envelope.scopeAuthoritySnapshot,
    handshake: () => ({ workspaceId: workspace, peer, capabilities: capabilities(payload) }),
    connect: connect ?? (async () => { throw new Error("Invitation journal serves inbound requests only.") }), withPeerConnection, onPeerAccessNotice, onPeerContact, onPeerOwnership, onPeerSuccession, onGrantUpdated, onSuccessionChanged, onError,
    assertActive, notify: () => { void import("../statePersistence")
      .then(({ reconcile }) => reconcile(defaultStorage, true, workspace))
      .catch(error => console.error("Workspace peer projection refresh failed", error)) },
  })
  if (!runtime) throw new Error("The workspace has no MetaMesh journal.")
  return runtime
}

export type WorkspaceMembershipEvents = Required<Pick<Parameters<typeof openInvitationReplica>[0],
  "onPeerOwnership" | "onPeerSuccession" | "onGrantUpdated" | "onSuccessionChanged">>
type MembershipHandlers = (workspaceId: string, replica: () => Awaited<ReturnType<typeof openInvitationReplica>>) => WorkspaceMembershipEvents

async function pullInvitedWorkspace(input: {
  envelope: MeshWorkspaceEnvelope
  invite: InvitationIssuer
  profile: LocalProfile
  advertisement: WorkspaceMemberBundle
  grant?: WorkspaceGrant
  connection: SyncConnection
  withPeerConnection?<T>(endpoint: string, run: (connection: SyncConnection) => Promise<T>): Promise<T>
  connectBlob?(endpoint: string): Promise<SyncConnection>
  connectArchive?(endpoint: string): Promise<SyncConnection>
  onPeerAccessNotice?(notice: unknown): Promise<void>
  onPeerContact?(peer: WorkspacePayloadPeer): void
  onDeparted?: Parameters<typeof openInvitationReplica>[0]["onDeparted"]
  membershipFor?: MembershipHandlers
  assertActive(): void
  payload?: PeerPayload
  invitationAuthority?: InvitationAuthorityPlan
  invitationRevision?: string | null
}) {
  const { envelope, invite, profile, advertisement, grant, connection, assertActive, payload, invitationAuthority, invitationRevision } = input
  const endpoint = invite.issuerEndpoint
  const workspaceId = envelope.workspaceId
  assertActive()
  if (connection.remoteEndpointId !== endpoint) throw new Error("Workspace invitation endpoint changed.")
  const issuer = invitationIssuerPeer(envelope, invite)
  const runtime: Awaited<ReturnType<typeof openInvitationReplica>> = await openInvitationReplica({
    ...input.membershipFor?.(workspaceId, () => runtime),
    envelope, profile, restore: true, assertActive, payload, invitationAuthority, invitationRevision, withPeerConnection: input.withPeerConnection,
    connectArchive: input.connectArchive, connectBlob: input.connectBlob, onDeparted: input.onDeparted,
    onPeerAccessNotice: input.onPeerAccessNotice, onPeerContact: input.onPeerContact,
    peer: { ...advertisement, ...(grant ? { grant, ownerPublicKey: envelope.ownerPublicKey,
      ownerCertificates: envelope.ownerCertificates as DeviceCertificate[] } : {}) },
    connect: async target => {
      assertActive()
      if (target !== endpoint) throw new Error("Workspace invitation endpoint changed.")
      return connection
    },
  })
  await runtime.dispatch({ type: "peerRoute", endpoint, handshake: { workspaceId, peer: issuer, capabilities: capabilities(payload) } }, { project: false })
  await runtime.pullPeer(endpoint)
  if (!(await defaultStorage.readAdmittedEditorState(workspaceId)).current) {
    throw new Error("The issuer has no admitted workspace to share.")
  }
  assertActive()
  return runtime
}

// A durable issuer route can supersede its pairing endpoint. Finish that exchange first.
async function retainInvitationRoutes(runtime: Awaited<ReturnType<typeof openInvitationReplica>>, envelope: MeshWorkspaceEnvelope,
  profile: LocalProfile, invite: InvitationIssuer) {
  for (const peer of envelope.peers) {
    const { deviceId, endpoint } = peer.advertisement.payload
    if (endpoint === invite.issuerEndpoint || deviceId === profile.device.deviceId) continue
    await runtime.dispatch({ type: "peerRoute", endpoint, handshake: {
      workspaceId: envelope.workspaceId, peer, capabilities: workspacePeerCapabilities,
    } }, { project: false })
  }
}

type EnrollmentWorkspaceConnection = {
  profile: LocalProfile
  invite: InvitationIssuer
  envelopes: MeshWorkspaceEnvelope[]
  connection: SyncConnection
  chat?: WorkspaceChatStore
  assertActive(): void
  guard(): Promise<void>
}

export async function serveEnrollmentWorkspaces(input: EnrollmentWorkspaceConnection & {
  invite: InvitationIssuer & { secret: string }
  approval: Uint8Array
}) {
  const { connection, envelopes, invite, profile, assertActive, guard, approval } = input
  const routes = new Map(envelopes.map(envelope => [envelope.workspaceId, envelope]))
  const replicas = new Map<string, Awaited<ReturnType<typeof openInvitationReplica>>>()
  const expected = await sha256Base64Url(approval)
  for (;;) {
    const request = await readWorkspacePeerOrPairing(connection)
    await guard()
    if (request.workspacePeer) {
      await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, async id => {
        const envelope = routes.get(id)
        if (!envelope) return
        const existing = replicas.get(id)
        if (existing) return existing
        const chat = workspaceChatPayloads(id, input.chat ?? {}, true)
        const runtime = await openInvitationReplica({ envelope, profile, peer: invitationIssuerPeer(envelope, invite), assertActive,
          payload: { readPeerPayload: () => chat.read(), receivePeerPayload: chat.receive } })
        replicas.set(id, runtime)
        return runtime
      }, request)
      continue
    }
    const { frame, stream } = request
    const secret = invite.secret
    if (inspectPairingFrame(frame).type === "enroll-rejected") {
      const reason = enrollmentRejection(decodePairingFrame(frame, "enroll-rejected", secret))
      await stream.send(encodePairingFrame("enroll-rejected-ack", secret, new Uint8Array()))
      await stream.closeSend()
      throw new Error(`The new device rejected workspace sync: ${reason}`)
    }
    const actual = new TextDecoder().decode(decodePairingFrame(frame, "enroll-ack", secret))
    if (actual !== expected) throw new Error("The device did not acknowledge the approved workspaces")
    await stream.send(encodePairingFrame("enroll-complete", secret, new Uint8Array()))
    await stream.closeSend()
    await awaitEnrollmentHandoffConfirmation(connection, secret)
    return
  }
}

export async function syncApprovedWorkspaces(input: EnrollmentWorkspaceConnection & {
  grants: WorkspaceGrant[]
  advertisements: WorkspaceMemberBundle[]
}) {
  const { envelopes, advertisements, grants, invite, profile, connection, assertActive, guard } = input
  const issuer = invite.issuerEndpoint
  for (const envelope of envelopes) {
    const workspace = envelope.workspaceId
    const advertisement = advertisements.find(value => value.advertisement.payload.workspaceId === workspace)
    if (!advertisement) throw new Error("The enrollment is missing a signed workspace route")
    const chat = input.chat && workspaceChatPayloads(workspace, input.chat, true)
    await guard()
    const replica = await pullInvitedWorkspace({ envelope, invite, profile, connection, advertisement, assertActive,
      grant: grants.find(value => value.payload.workspaceId === workspace),
      payload: chat && { receivePeerPayload: chat.receive } })
    await replica.flushPeer(issuer)
    if (chat) {
      await replica.pullPeerPayload(issuer)
      for (const page of await chat.read()) await replica.sendPeerPayload(issuer, page, undefined, guard)
    }
    await retainInvitationRoutes(replica, envelope, profile, invite)
  }
}

export async function pullInvitedWorkspaces(input: {
  profile: LocalProfile
  invite: WorkspaceJoinInvitation
  node: SyncNode
  envelopes: MeshWorkspaceEnvelope[]
  grants: WorkspaceGrant[]
  advertisements: WorkspaceMemberBundle[]
  assertActive(): void
  invitationPlans?: Array<{ workspaceId: string; plan: InvitationAuthorityPlan; revision: string | null }>
  onPeerAccessNotice?(workspaceId: string, notice: unknown): Promise<void>
  onPeerContact?(workspaceId: string, peer: WorkspacePayloadPeer): void
  runtimes: Map<string, Awaited<ReturnType<typeof openInvitationReplica>>>
  onDeparted: NonNullable<Parameters<typeof openInvitationReplica>[0]["onDeparted"]>
  membershipFor: MembershipHandlers
  payloadFor?(workspaceId: string): PeerPayload
}) {
  const { profile, invite, node, envelopes, grants, advertisements, assertActive } = input
  assertActive()
  const endpoint = invite.issuerEndpoint
  const connection = await dialWorkspacePeer(node, endpoint)
  const { runtimes } = input
  try {
    for (const envelope of envelopes) {
      const workspace = envelope.workspaceId
      const advertisement = advertisements.find(bundle => bundle.advertisement.payload.workspaceId === workspace)
      const grant = grants.find(value => value.payload.workspaceId === workspace)
      if (!advertisement || !grant) throw new Error("Missing invited workspace credentials.")
      const prepared = input.invitationPlans?.find(item => item.workspaceId === workspace)
      const runtime: Awaited<ReturnType<typeof openInvitationReplica>> = await pullInvitedWorkspace({ envelope, invite, profile, advertisement, grant, connection, assertActive,
        connectArchive: async target => { assertActive(); return dialWorkspacePeer(node, target) },
        connectBlob: async target => { assertActive(); return connectWorkspaceBlob(node, await runtime.peerRoutes(), target) },
        payload: input.payloadFor?.(workspace),
        onPeerAccessNotice: input.onPeerAccessNotice && (notice => input.onPeerAccessNotice!(workspace, notice)),
        onPeerContact: input.onPeerContact && (peer => input.onPeerContact!(workspace, peer)),
        membershipFor: input.membershipFor, onDeparted: input.onDeparted,
        withPeerConnection: (target, run) => withWorkspacePeerConnection(node, target, () => {
          assertActive()
          // During the initial pull only the issuer is authorized. A live
          // replica also has SDK-verified routes learned from incoming peers.
          if (!runtimes.has(workspace) && target !== endpoint) throw new Error("Workspace invitation endpoint changed.")
        }, run),
        invitationAuthority: prepared?.plan, invitationRevision: prepared?.revision })
      await retainInvitationRoutes(runtime, envelope, profile, invite)
      runtimes.set(workspace, runtime)
    }
  } finally { await connection.close().catch(() => undefined) }
}
