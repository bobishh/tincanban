import type { LocalProfile } from "../../domain/identity"
import type { WorkspacePayloadPeer, SendWorkspacePayload } from "@meta-uber/mesh-workspace"
import { createRustyPeerPayload } from "../rusty/rustyPeerPayload"
import { createIdentityWorkspaceReplicaPayload } from "../identity/identityWorkspaceReplicaPayload"
import { peerStore, type PeerStore } from "./peerStore"
import { workspaceChatPayloads, type WorkspaceChatStore } from "./workspacePeerMetadata"

/** SDK invokes these callbacks only after verifying the peer handshake. */
export function createInvitationPayload(workspaceId: string, profile: LocalProfile, store: WorkspaceChatStore & { hasWorkspace?(id: string): Promise<boolean> }, guard: () => Promise<void>, peers: PeerStore = peerStore) {
  const rusty = createRustyPeerPayload({ workspaceId, profile, peers, guard })
  const identity = createIdentityWorkspaceReplicaPayload({ workspaceId, profile, guard, hasWorkspace: store.hasWorkspace })
  const chat = workspaceChatPayloads(workspaceId, store, false)
  return {
    async readPeerPayload(peer: WorkspacePayloadPeer) { return [...await identity.read(peer), ...await rusty.read(peer), ...await chat.read()] },
    async sendPeerPayload(peer: WorkspacePayloadPeer, send: SendWorkspacePayload) {
      const failures: unknown[] = []
      try { await identity.send(peer, send) } catch (error) { failures.push(error) }
      try { await rusty.sendPeerPayload(peer, send) } catch (error) { failures.push(error) }
      try { for (const payload of await chat.read()) await send(payload, guard) } catch (error) { failures.push(error) }
      if (failures.length === 1) throw failures[0]
      if (failures.length) throw new AggregateError(failures, "Workspace payload delivery failed")
    },
    async receivePeerPayload(peer: WorkspacePayloadPeer, payload: unknown, ensureCurrent: () => Promise<void>) {
      if (!await identity.receive(peer, payload, ensureCurrent) && !await rusty.receive(peer, payload, ensureCurrent)) {
        await chat.receive(peer, payload, ensureCurrent)
      }
    },
  }
}
