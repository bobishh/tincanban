import { type ScopedInvitation } from "@meta-uber/mesh-pairing"
import type { LocalProfile } from "../../domain/identity"
import type { WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import type { DeviceSyncState, WorkspaceJoinPayload } from "./deviceSyncState"
import type { SyncConnection, SyncNode, SyncTransport } from "./transport"
import type { WorkspaceSyncStore } from "./workspaceSyncStore"
import { type LiveWorkspaceSync } from "./workspaceSetLive"
import { BrowserWorkspaceJoinGuest } from "@meta-uber/mesh-runtime"
import { meshNetworkConnection, meshNetworkIO } from "@meta-uber/mesh-transport"
import { WasmWorkspaceJoinHandshake, meshIngressBudgetProfile } from "../../iroh"
import { registerWorkspaceInRoot } from "../../domain/personalRoot"
import { defaultStorage } from "../../storage"
import { meshOwnersMatch, validWorkspaceJoinPayload } from "./deviceSyncState"
import type { MeshWorkspaceEnvelope } from "./workspaceConnectionState"
import { createInvitationRoutes } from "./workspaceInvitationRoutes"
import { prepareWorkspaceInvitation } from "./workspaceInvitationInstall"
import { startWorkspacePeerListener } from "./workspacePeerListener"
import { meshTrace } from "../../diagnostics/meshTrace"
import { createInvitationPayload } from "./workspaceInvitationPayload"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { applyPeerAccessNotice, recordPeerContact, workspacePeerRegistry, workspaceMembershipEvents, startPeerDelivery, workspacePeerSession } from "./workspacePeerRuntime"
import { SigningAuthorityChangedError } from "../../domain/signingContext"
import { startPersistentNode } from "./persistentNode"

export type WorkspaceJoinBrowserContext = {
  state: DeviceSyncState
  workspaceStore: WorkspaceSyncStore
  workspaceConnection?: {
    createGuestAdvertisements(ids: string[], endpoint: string, profile: LocalProfile): Promise<WorkspaceMemberBundle[]>
    prepareInvitation(envelopes: unknown, ids: string[], profile: LocalProfile, grants: WorkspaceJoinPayload["grants"]): Promise<{ install(): Promise<void> }>
    resumeAll(node: SyncNode): Promise<void>
    waitUntilListening(): Promise<void>
    pauseAll(): Promise<void>
    startInstanceNode(): Promise<SyncNode>
  }
  transport: SyncTransport
  getProfile: () => Promise<LocalProfile>
  displayName?: () => string
  currentRun: () => number
  waitToReconnect: (milliseconds: number) => Promise<void>
  setNode: (node: SyncNode | undefined) => void
  getNode: () => SyncNode | undefined
  setLiveSession: (session: LiveWorkspaceSync | undefined) => void
  clearPairingLocation: () => void
}

type WorkspaceJoinInvite = Extract<ScopedInvitation, { kind: "workspace-join" }>

async function prepareGuestRoutes(ids: string[], node: SyncNode, profile: LocalProfile, assertActive: () => void) {
  try {
    return await createInvitationRoutes(ids, node.endpointId, node.endpointId, profile)
  } catch (error) {
    assertActive()
    if (!(error instanceof SigningAuthorityChangedError)) throw error
    return createInvitationRoutes(ids, node.endpointId, node.endpointId, profile)
  }
}

export async function connectWorkspaceJoin(context: WorkspaceJoinBrowserContext, run: number, invite: WorkspaceJoinInvite) {
  const profile = await context.getProfile()
  if (profile.identity.personId === invite.issuerPersonId) {
    throw new Error("This invite is for another person, but this browser uses the owner's identity. Use a separate identity to join as an editor.")
  }
  const assertActive = () => { if (context.currentRun() !== run) throw new Error("Workspace join was cancelled") }
  const node = await startPersistentNode(context.transport)
  let connection: SyncConnection | undefined
  let adopted = false
  let registered = false
  let pendingSession: LiveWorkspaceSync | undefined
  try {
    assertActive()
    context.setNode(node)
    registered = true
    const workspaceIds = invite.workspaces.map(item => item.id)
    const advertisements = await prepareGuestRoutes(workspaceIds, node, profile, assertActive)
    assertActive()
    connection = meshNetworkConnection(await meshNetworkIO(node.dialRelay ? node.dialRelay(invite.issuerEndpoint) : node.dial(invite.issuerEndpoint)),
      meshIngressBudgetProfile())
    const stream = await connection.openStream()
    const request = new TextEncoder().encode(JSON.stringify({ invitationId: invite.invitationId,
      personId: profile.identity.personId, displayName: context.displayName?.() || profile.identity.displayName, meshPeers: advertisements }))
    context.state.step.value = "workspace-guest-waiting"
    const guest = new BrowserWorkspaceJoinGuest(new WasmWorkspaceJoinHandshake(invite.secret, "guest"))
    await guest.handle(stream, connection, request, async bytes => {
      const received = JSON.parse(new TextDecoder().decode(bytes)) as WorkspaceJoinPayload
      if (!validWorkspaceJoinPayload(received, workspaceIds, profile.identity.personId) || !meshOwnersMatch(received.meshWorkspaces, invite.issuerPersonId)) {
        throw new Error("Workspace approval is incomplete or names another owner")
      }
      assertActive()
      const envelopes = received.meshWorkspaces as MeshWorkspaceEnvelope[]
      const { createInvitationCommitPort, pullInvitedWorkspaces } = await import("../../runtime/workspaceInvitation")
      const port = createInvitationCommitPort({ profile, envelopes, advertisements, assertActive })
      const approval = await prepareWorkspaceInvitation({ envelopes, workspaceIds, grants: received.grants,
        profile, port, now: Date.now(), assertActive })
      await approval.install()
      for (const workspaceId of workspaceIds) await defaultStorage.restoreWorkspaceCopy(workspaceId)
      const session = { node, profile, state: context.state, assertActive }
      const { runtimes, findDeparture, onDeparted } = workspacePeerRegistry(profile, assertActive)
      await pullInvitedWorkspaces({ profile, invite, node, grants: received.grants, advertisements, assertActive, runtimes, onDeparted,
        envelopes, invitationPlans: approval.entries,
        membershipFor: (workspace, replica) => workspaceMembershipEvents(session, workspace, replica),
        payloadFor: workspaceId => createInvitationPayload(workspaceId, profile, context.workspaceStore,
          async () => { assertActive(); await assertPeerAuthorityCurrent(workspaceId) }),
        onPeerContact: (workspaceId, peer) => {
          if (peer.device === invite.issuerDeviceId && peer.person !== invite.issuerPersonId) throw new Error("Workspace issuer identity changed")
          recordPeerContact(context.state, workspaceId, invite.issuerPersonId, peer)
        }, onPeerAccessNotice: (workspaceId, notice) => applyPeerAccessNotice(session, workspaceId, notice) })
      const listener = await startWorkspacePeerListener(node, runtimes, error => meshTrace("peer.ingress.failed",
        { reason: error instanceof Error ? error.message : String(error) }, "warn"), undefined, findDeparture)
      startPeerDelivery(runtimes)
      pendingSession = workspacePeerSession(session, runtimes, listener)
      assertActive()
      await defaultStorage.updatePersonalRootForIdentity(profile.identity.personId, root => {
        if (!root) return null
        root.workspaces ??= {}
        for (const id of workspaceIds) registerWorkspaceInRoot(root, id, id, "import")
        return root
      })
      await context.workspaceStore.activate(invite.workspaces[0]!.id)
      context.state.selectedWorkspaceIds.value = workspaceIds
      context.setLiveSession(pendingSession)
      adopted = true
      return { value: received, acknowledgement: new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))) }
    })
    assertActive()
    context.state.step.value = "workspace-guest-done"
    context.clearPairingLocation()
  } finally {
    await connection?.close().catch(() => {})
    if (!adopted) {
      const ownsNode = !registered || context.getNode() === node
      if (ownsNode) {
        if (registered) context.setNode(undefined)
        if (pendingSession) await pendingSession.close().catch(() => {})
        else await node.close("Workspace invitation completed").catch(() => {})
      }
    }
  }
}
