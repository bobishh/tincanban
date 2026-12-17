import type { WorkspaceMemberBundle, WorkspacePayloadPeer, WorkspaceDepartureLookup } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../../domain/identity"
import type { DeviceCertificate, WorkspaceGrant } from "../../domain/model"
import { defaultStorage } from "../../storage"
import { openInvitationReplica, type WorkspaceMembershipEvents } from "../../runtime/workspaceInvitation"
import { meshTrace } from "../../diagnostics/meshTrace"
import { connectWorkspaceBlob } from "./workspacePeerBlobAccess"
import { peerStore, type WorkspaceMeshCredential } from "./peerStore"
import { meshCatalog, departures, ownerAuthorities } from "./workspaceCredentialCatalog"
import { createInvitationRoutes, refreshWorkspacePeerHandshake } from "./workspaceInvitationRoutes"
import { createInvitationPayload } from "./workspaceInvitationPayload"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { admittedWorkspaceDevices, adoptPeerAccessNotice, resumePendingWorkspaceAuthority, revokeWorkspaceDevice, revokeWorkspaceParticipant } from "./workspaceOwnerRevocation"
import { startPersistentNode } from "./persistentNode"
import { startWorkspacePeerListener } from "./workspacePeerListener"
import { createWorkspaceKeeperPort } from "./workspaceKeeperPort"
import { workspaceLiveOperations } from "./workspaceLiveOperations"
import { dialWorkspacePeer, withWorkspacePeerConnection, type SyncNode, type SyncTransport } from "./transport"
import type { DeviceSyncState } from "./deviceSyncState"
import type { WorkspaceSyncStore } from "./workspaceSyncStore"

/** Keep only the signed route for retired copies, including those removed during a live session. */
export function workspacePeerRegistry(profile: LocalProfile, assertActive: () => void) {
  const runtimes = new Map<string, Replica>()
  const departed = new Map<string, WorkspaceMemberBundle>()
  const findDeparture: WorkspaceDepartureLookup = async workspace => {
    const route = departed.get(workspace)
    if (!route) return
    const credential = await peerStore.getWorkspaceCredential(workspace)
    if (!credential) return
    const grant = credential.localGrant as WorkspaceGrant | undefined
    const departure = departures(credential).find(item => item.record.payload.personId === profile.identity.personId &&
      item.record.payload.accessEpoch === (grant?.payload.accessEpoch ?? 1))
    assertActive()
    if (!departure || !grant) return
    const ownerCertificates = credential.ownerCertificates as DeviceCertificate[]
    const peer = { ...route, grant, ownerPublicKey: credential.ownerPublicKey, ownerCertificates }
    return { credential: { ...credential, ownerCertificates }, peer, departure }
  }
  const onDeparted = async (workspace: string, peer: WorkspaceMemberBundle) => {
    assertActive()
    runtimes.get(workspace)?.stop()
    runtimes.delete(workspace)
    departed.set(workspace, peer)
    await defaultStorage.clearDepartedWorkspaceCopy(workspace)
  }
  return { runtimes, departed, findDeparture, onDeparted }
}

/** Reopen persisted SDK routes on the durable instance endpoint. */
export async function openWorkspacePeerSession(input: { transport: SyncTransport; state: DeviceSyncState;
  workspaceStore?: WorkspaceSyncStore; availableWorkspaceIds: string[]; getProfile(): Promise<LocalProfile>; assertActive(): void; node?: SyncNode }) {
  const { assertActive, state } = input
  const stored = await peerStore.listWorkspaceCredentials()
  const available = new Set(input.availableWorkspaceIds)
  const root = stored.some(item => !available.has(item.workspaceId)) ? await defaultStorage.loadPersonalRoot() : null
  const credentials = stored.filter(item => available.has(item.workspaceId) || root?.workspaces[item.workspaceId]?.forgotten)
  if (!credentials.length) return undefined
  const profile = await input.getProfile()
  const node = input.node ?? await startPersistentNode(input.transport)
  const registry = workspacePeerRegistry(profile, assertActive)
  const { runtimes, departed, findDeparture } = registry
  const context = { node, profile, state, assertActive, workspaceStore: input.workspaceStore }
  try {
    for (const credential of credentials) {
      await registerSavedWorkspace(context, registry, credential, !available.has(credential.workspaceId))
    }
    meshTrace("peer.session.registered", { workspaces: [...runtimes.keys()], count: runtimes.size })
    if (!runtimes.size && !departed.size) { await node.close("No saved workspace routes"); return undefined }
    const listener = await startWorkspacePeerListener(node, runtimes, error => meshTrace("peer.ingress.failed",
      { reason: error instanceof Error ? error.message : String(error) }, "warn"), undefined, findDeparture)
    startPeerDelivery(runtimes)
    const session = workspacePeerSession(context, runtimes, listener)
    return { node, session, workspaceIds: [...runtimes.keys()].filter(workspace => available.has(workspace)) }
  } catch (error) {
    for (const runtime of runtimes.values()) runtime.stop()
    if (!input.node) await node.close("Workspace session failed").catch(() => {})
    throw error
  }
}

async function registerSavedWorkspace(context: PeerContext, registry: ReturnType<typeof workspacePeerRegistry>,
  credential: WorkspaceMeshCredential, hidden: boolean) {
  const { node, state, profile, assertActive } = context
  const { runtimes, departed, findDeparture, onDeparted } = registry
  const workspace = credential.workspaceId
  if (hidden) await resumePendingWorkspaceAuthority(workspace, profile, assertActive)
  assertActive()
  const [route] = await createInvitationRoutes([workspace], node.endpointId, node.endpointId, profile)
  const grant = credential.localGrant as WorkspaceGrant | undefined
  const local: WorkspaceMemberBundle = { ...route!, ...(grant ? { grant, ownerPublicKey: credential.ownerPublicKey,
    ownerCertificates: credential.ownerCertificates as DeviceCertificate[] } : {}) }
  if (hidden || departures(credential).length) {
    departed.set(workspace, local)
    if (await findDeparture(workspace)) {
      if (hidden) await defaultStorage.clearDepartedWorkspaceCopy(workspace)
      else state.revokedWorkspaceIds.value = [...new Set([...state.revokedWorkspaceIds.value, workspace])]
      return
    }
    departed.delete(workspace)
    if (hidden && !await defaultStorage.readWorkspaceRevision(workspace)) return
  }
  await assertPeerAuthorityCurrent(workspace)
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: credential.ownerPersonId,
    ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates, transportSecret: credential.transportSecret,
    epoch: credential.epoch, peers: [local], ownerHistory: ownerAuthorities(credential).slice(1),
    scopeAuthoritySnapshot: credential.scopeAuthoritySnapshot, ...meshCatalog(credential) }
  const runtime = await openPeerReplica(context, envelope, local, {
    onDeparted,
    onPeerContact: peer => {
      if (!hidden) recordPeerContact(state, workspace, credential.ownerPersonId, peer)
    },
    onPeerAccessNotice: notice => applyPeerAccessNotice({ state, profile, assertActive }, workspace, notice),
    onError: error => meshTrace("peer.runtime.failed", { workspaceId: workspace,
      reason: error instanceof Error ? error.message : String(error) }, "warn"),
  })
  if (hidden) {
    if ((await runtime.departure())?.state === "pending") runtimes.set(workspace, runtime)
    return
  }
  const endpoints = await runtime.peerEndpoints()
  meshTrace("peer.runtime.registration", { workspaceId: workspace, routeCount: endpoints.length })
  const pendingSuccession = await runtime.successionProposal().catch(error => {
    if (error instanceof Error && error.message === "Workspace ownership transfer is pending") return null
    throw error
  })
  if (endpoints.length || pendingSuccession?.committed) {
    runtimes.set(workspace, runtime)
    await projectPeerMembership(runtime, workspace, state, profile.identity.personId === credential.ownerPersonId)
  }
}

export async function applyPeerAccessNotice({ state, profile, assertActive }: Pick<PeerContext, "state" | "profile" | "assertActive">,
  workspaceId: string, notice: unknown) {
  meshTrace("peer.notice.received", { workspaceId })
  const revoked = await adoptPeerAccessNotice({ workspaceId, profile, notice, assertActive })
  meshTrace("peer.notice.applied", { workspaceId })
  if (revoked) {
    state.revokedWorkspaceIds.value = [...new Set([...state.revokedWorkspaceIds.value, workspaceId])]
    state.liveWorkspaceIds.value = state.liveWorkspaceIds.value.filter(id => id !== workspaceId)
  } else {
    state.ownershipRevision.value += 1
  }
  const { reconcile } = await import("../../statePersistence")
  await reconcile(defaultStorage, true, workspaceId)
}

export function recordPeerContact(state: DeviceSyncState, workspace: string, ownerPersonId: string, peer: WorkspacePayloadPeer) {
  const previous = state.meshPeers.value.find(item => item.workspaceId === workspace && item.deviceId === peer.device)
  const role = peer.person === ownerPersonId ? "owner" : (peer.member?.grant?.payload.role ?? previous?.role ?? "visitor")
  state.meshPeers.value = [...state.meshPeers.value.filter(item => item.workspaceId !== workspace || item.deviceId !== peer.device),
    { workspaceId: workspace, personId: peer.person, deviceId: peer.device, role, endpoint: peer.member?.advertisement.payload.endpoint ?? previous?.endpoint ?? "",
      online: true, lastSeen: new Date().toISOString() }]
}

type Replica = Awaited<ReturnType<typeof openInvitationReplica>>
type ReplicaOptions = Parameters<typeof openInvitationReplica>[0]
type PeerContext = {
  node: SyncNode
  profile: LocalProfile
  state: DeviceSyncState
  workspaceStore?: WorkspaceSyncStore
  assertActive(): void
}

export async function openPeerReplica({ node, profile, state, assertActive, workspaceStore }: PeerContext,
  envelope: ReplicaOptions["envelope"], peer: WorkspaceMemberBundle,
  events: Pick<ReplicaOptions, "onDeparted" | "onPeerContact" | "onPeerAccessNotice" | "onError"> = {}) {
  const workspace = envelope.workspaceId
  const guard = async () => { assertActive(); await assertPeerAuthorityCurrent(workspace) }
  const runtime: Replica = await openInvitationReplica({
    envelope, peer, profile, assertActive, ...events,
    payload: createInvitationPayload(workspace, profile, workspaceStore ?? {}, guard),
    connectArchive: async endpoint => { assertActive(); return dialWorkspacePeer(node, endpoint) },
    connectBlob: async endpoint => { await guard(); return connectWorkspaceBlob(node, await runtime.peerRoutes(), endpoint) },
    withPeerConnection: (target, operation) => withWorkspacePeerConnection(node, target, guard, operation),
    ...workspaceMembershipEvents({ node, profile, state, assertActive }, workspace, () => runtime),
  })
  return runtime
}

function setSuccession(state: DeviceSyncState, workspace: string, summary: Parameters<NonNullable<ReplicaOptions["onSuccessionChanged"]>>[0]) {
  state.meshSuccession.value = [...state.meshSuccession.value.filter(item => item.workspaceId !== workspace),
    ...(summary ? [{ workspaceId: workspace, ...summary }] : [])]
}

async function refreshMembership({ node, profile, state, assertActive }: PeerContext, workspace: string, replica: Replica, ownershipChanged: boolean) {
  await refreshWorkspacePeerHandshake(replica, workspace, node.endpointId, profile, assertActive)
  if (ownershipChanged) setSuccession(state, workspace, null)
  state.ownershipRevision.value += 1
  const { reconcile } = await import("../../statePersistence")
  await reconcile(defaultStorage, true, workspace)
}

export function workspaceMembershipEvents(context: PeerContext, workspace: string, replica: () => Replica): WorkspaceMembershipEvents {
  const { profile, state, assertActive } = context
  return {
    onSuccessionChanged: summary => setSuccession(state, workspace, summary),
    onGrantUpdated: () => refreshMembership(context, workspace, replica(), false),
    async onPeerSuccession(source, proposal, ensureCurrent) {
      const { commitWorkspaceSuccession } = await import("./workspaceOwnershipCommit")
      await commitWorkspaceSuccession({ workspaceId: workspace, source, proposal, profile, runtime: replica(), assertActive, ensureCurrent })
      await refreshMembership(context, workspace, replica(), true)
    },
    async onPeerOwnership(source, proposal, ensureCurrent) {
      const { commitWorkspaceOwnership } = await import("./workspaceOwnershipCommit")
      await commitWorkspaceOwnership({ workspaceId: workspace, source, proposal, profile, assertActive, ensureCurrent })
      await refreshMembership(context, workspace, replica(), true)
    },
  }
}

export async function projectPeerMembership(runtime: Replica, workspace: string, state: DeviceSyncState, owner: boolean) {
  setSuccession(state, workspace, (await runtime.succession()).summary)
  if (owner) {
    const members = await runtime.invitationMembers()
    state.meshPeers.value = [...state.meshPeers.value.filter(peer => peer.workspaceId !== workspace),
      ...members.map(member => ({ workspaceId: workspace, personId: member.person, deviceId: member.device,
        role: member.grant.payload.role, endpoint: "", online: false, lastSeen: "" }))]
  }
}

export function startPeerDelivery(runtimes: ReadonlyMap<string, Replica>) {
  for (const runtime of runtimes.values()) runtime.start()
  for (const [workspace, runtime] of runtimes) {
    void import("./workspaceSuccessionActions").then(async module => {
      if (!await module.retryPendingSuccession(workspace, runtime)) {
        runtime.scheduleSuccessionDelivery(() => module.retryPendingSuccession(workspace, runtime))
      }
    })
      .catch(error => meshTrace("peer.succession.retry.failed", { workspaceId: workspace,
        reason: error instanceof Error ? error.message : String(error) }, "warn"))
  }
}

export function workspacePeerSession(context: PeerContext, runtimes: ReadonlyMap<string, Replica>,
  listener: Awaited<ReturnType<typeof startWorkspacePeerListener>>) {
  const { node, profile, state, assertActive } = context
  let closed = false
  return {
    done: listener.done,
    keeper: createWorkspaceKeeperPort({ runtimes, profile, peers: () => state.meshPeers.value, assertActive }),
    async admittedDevices(workspaceId: string, personId: string) {
      const runtime = runtimes.get(workspaceId)
      if (!runtime) throw new Error("Workspace peer session is unavailable")
      return admittedWorkspaceDevices(workspaceId, personId, profile, assertActive)
    },
    async revokeDevice(workspaceId: string, personId: string, deviceId: string) {
      const runtime = runtimes.get(workspaceId)
      if (!runtime) throw new Error("Workspace peer session is unavailable")
      await revokeWorkspaceDevice({ workspaceId, personId, deviceId, profile, assertActive })
    },
    ...workspaceLiveOperations(runtimes, assertActive, profile, (workspaceId, runtime) =>
      refreshMembership(context, workspaceId, runtime, true)),
    async revokePerson(workspaceId: string, personId: string) {
      const runtime = runtimes.get(workspaceId)
      if (!runtime) throw new Error(`No registered peer runtime for workspace ${workspaceId}`)
      await revokeWorkspaceParticipant({ workspaceId, personId, profile, runtime, assertActive })
      state.meshPeers.value = state.meshPeers.value.filter(peer => peer.workspaceId !== workspaceId || peer.personId !== personId)
    },
    async close() {
      if (closed) return
      closed = true
      for (const runtime of runtimes.values()) runtime.stop()
      await listener.close()
      await node.close("Workspace session closed").catch(() => {})
    }
  }
}
