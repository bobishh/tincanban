import { meshNetworkConnection, meshNetworkIO } from "@meta-uber/mesh-transport"
import type { WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import type { WorkspaceJoinInvitation } from "@meta-uber/mesh-pairing"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceGrant } from "../domain/model"
import { meshIngressBudgetProfile } from "../iroh"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import type { MeshWorkspaceEnvelope } from "./durableMeshBase"
import { peerStore } from "./peerStore"
import type { SyncConnection, SyncNode } from "./transport"

const capabilities = ["iroh-gossip-v1", "automerge-sync-v1", "device-revocation-v1"]

export function invitationOwnerPeer(envelope: MeshWorkspaceEnvelope, invite: WorkspaceJoinInvitation) {
  const peer = envelope.peers.find(bundle => bundle.advertisement.payload.deviceId === invite.issuerDeviceId &&
    bundle.advertisement.payload.endpoint === invite.issuerEndpoint)
  if (!peer) throw new Error("The invitation owner has no signed workspace route.")
  return peer
}

export async function openInvitationReplica(input: {
  envelope: MeshWorkspaceEnvelope
  profile: LocalProfile
  peer: WorkspaceMemberBundle
  connect(endpoint: string): Promise<SyncConnection>
  assertActive(): void
  restore?: boolean
}) {
  const { envelope, profile, peer, connect, assertActive, restore } = input
  const workspace = envelope.workspaceId
  const credential = await peerStore.getWorkspaceCredential(workspace)
  const runtime = await openBrowserWorkspaceEngine({
    workspace, profile, restore, genesisOwner: credential?.genesisOwnerPersonId ?? envelope.ownerPersonId,
    accessEpoch: peer.grant?.payload.accessEpoch, archiveAuthority: envelope.scopeAuthoritySnapshot,
    handshake: () => ({ workspaceId: workspace, peer, capabilities }),
    connect, assertActive, notify: () => {},
  })
  if (!runtime) throw new Error("The workspace has no MetaMesh journal.")
  return runtime
}

export async function pullInvitedWorkspaces(input: {
  profile: LocalProfile
  invite: WorkspaceJoinInvitation
  node: SyncNode
  envelopes: MeshWorkspaceEnvelope[]
  grants: WorkspaceGrant[]
  advertisements: WorkspaceMemberBundle[]
  assertActive(): void
}) {
  const { profile, invite, node, envelopes, grants, advertisements, assertActive } = input
  assertActive()
  const endpoint = invite.issuerEndpoint
  const connection = meshNetworkConnection(await meshNetworkIO(node.dialRelay ? node.dialRelay(endpoint) : node.dial(endpoint)),
    meshIngressBudgetProfile())
  try {
    if (connection.remoteEndpointId !== endpoint) throw new Error("Workspace invitation endpoint changed.")
    for (const envelope of envelopes) {
      assertActive()
      const workspace = envelope.workspaceId
      const advertisement = advertisements.find(bundle => bundle.advertisement.payload.workspaceId === workspace)
      const grant = grants.find(value => value.payload.workspaceId === workspace)
      if (!advertisement || !grant) throw new Error("Missing invited workspace credentials.")
      const owner = invitationOwnerPeer(envelope, invite)
      const runtime = await openInvitationReplica({
        envelope, profile, restore: true, assertActive,
        peer: { ...advertisement, grant, ownerPublicKey: envelope.ownerPublicKey,
          ownerCertificates: owner.certificates },
        connect: async target => {
          assertActive()
          if (target !== endpoint) throw new Error("Workspace invitation endpoint changed.")
          return connection
        },
      })
      await runtime.dispatch({ type: "peerRoute", endpoint, handshake: { workspaceId: workspace, peer: owner, capabilities } })
      await runtime.pullPeer(endpoint)
      if ((await runtime.projection())?.id !== workspace) throw new Error("The owner has no admitted workspace to share.")
    }
  } finally { await connection.close().catch(() => undefined) }
}
