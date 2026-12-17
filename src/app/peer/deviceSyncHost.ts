import { createPairingSecret, createWorkspaceJoinInvite, invitationUrl } from "@meta-uber/mesh-pairing"
import { BrowserWorkspaceJoinHost } from "@meta-uber/mesh-runtime"
import { workspacePeerCapabilities, createKeeperInvitationApproval, type WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import { WasmWorkspaceJoinHandshake } from "../../iroh"
import { showInviteQr } from "./deviceSyncInviteView"
import { startPersistentNode } from "./persistentNode"
import { prepareWorkspaceInvitationHost } from "./workspaceInvitationHost"
import { openPeerReplica, workspacePeerRegistry, projectPeerMembership, workspacePeerSession, startPeerDelivery } from "./workspacePeerRuntime"
import { startWorkspacePeerListener } from "./workspacePeerListener"
import { createWorkspaceGrant } from "../../domain/proofs"
import { workspaceOwnerSigningContext } from "./workspaceOwnerSigning"
import { assertSigningContextCurrent } from "../../domain/signingContext"
import { canonicalizeJson } from "../../domain/identity"
import { peerStore } from "./peerStore"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { WorkspaceConnectionConflict } from "../identity/identityWorkspaceRouteRecovery"
import type { SyncNode } from "./transport"
import { type LiveWorkspaceSync } from "./workspaceSetLive"
import { userMessage } from "./deviceSyncState"
import type { PairingContext } from "./deviceSyncContext"
import type { JoinDecision } from "./deviceSyncJoinApproval"
import { meshTrace } from "../../diagnostics/meshTrace"
import type { WorkspaceGrant } from "../../domain/model"

export type WorkspaceHostContext = Pick<PairingContext,
  "state" | "workspaceStore" | "availableWorkspaces" | "origin" | "transport" | "getProfile" | "nextRun" | "currentRun"> & {
  setNode: (node: SyncNode | undefined) => void
  attachLiveSession: (session: LiveWorkspaceSync, run: number) => void
  waitForJoinDecision: (personId: string, displayName: string, ownerConnection?: boolean) => Promise<JoinDecision | null>
}

export async function generateWorkspaceInvite(context: WorkspaceHostContext) {
  if (context.state.selectedWorkspaceIds.value.length === 0) return
  const reset = context.state.step.value === "error" ? context.state.connectionConflict.value : ""
  context.state.connectionConflict.value = ""
  try {
    await createWorkspaceHost(context, reset)
  } catch (err) {
    console.error("generateWorkspaceInvite failed", err)
    context.state.step.value = "error"
    if (err instanceof WorkspaceConnectionConflict) {
      context.state.connectionConflict.value = err.workspaceId
      context.state.error.value = err.message
    } else context.state.error.value = userMessage(err, "Couldn’t generate invite.")
  }
}

async function selectHostWorkspaces(context: WorkspaceHostContext) {
  const ids = [...context.state.selectedWorkspaceIds.value]
  const workspaces = ids.map(id => {
    const item = context.availableWorkspaces.find(item => item.id === id)
    if (!item) throw new Error("Selected workspace is unavailable")
    return item
  })
  if (new Set(ids).size !== ids.length) throw new Error("Selected workspace is unavailable")
  const run = context.nextRun()
  const assertActive = () => { if (context.currentRun() !== run) throw new Error("Workspace invitation was cancelled") }
  const profile = await context.getProfile()
  for (const [index, id] of ids.entries()) {
    await assertPeerAuthorityCurrent(id)
    const authority = await peerStore.getWorkspaceAuthority(id) ?? await peerStore.getWorkspaceCredential(id)
    assertActive()
    if (!authority || authority.ownerPersonId !== profile.identity.personId || authority.ownerPublicKey !== profile.identity.publicKey) {
      throw new Error(`Only the workspace owner can invite peers to ${workspaces[index]!.title}`)
    }
  }
  return { ids, workspaces, profile, run, assertActive }
}

async function createWorkspaceHost(context: WorkspaceHostContext, resetWorkspaceId: string) {
  const { ids, workspaces, profile, run, assertActive } = await selectHostWorkspaces(context)
  const node = await startPersistentNode(context.transport)
  assertActive()
  context.setNode(node)
  const { credentials, routes, envelopes } = await prepareWorkspaceInvitationHost(ids, node, profile, assertActive, resetWorkspaceId).catch(async error => {
    await node.close("Workspace invitation failed").catch(() => {})
    throw error
  })
  const { runtimes, findDeparture, onDeparted } = workspacePeerRegistry(profile, assertActive)
  const host = { node, profile, state: context.state, assertActive, workspaceStore: context.workspaceStore }
  try {
    for (const [index, envelope] of envelopes.entries()) {
      const runtime = await openPeerReplica(host, envelope, routes[index]!, { onDeparted })
      runtimes.set(envelope.workspaceId, runtime)
      await projectPeerMembership(runtime, envelope.workspaceId, context.state, true)
    }
    const invite = createWorkspaceJoinInvite(node.endpointId, createPairingSecret(), profile, workspaces)
    let pendingReceipt: { recipient: string; decision: JoinDecision } | undefined
    const listener = await startWorkspacePeerListener(node, runtimes, error => meshTrace("peer.ingress.failed",
      { reason: error instanceof Error ? error.message : String(error) }, "warn"), async (frame, stream, connection) => {
      assertActive()
      const host = new BrowserWorkspaceJoinHost(new WasmWorkspaceJoinHandshake(invite.secret, "host"))
      let expectedAcknowledgement: Uint8Array | undefined
      await host.handle(frame, stream, connection, {
        request(bytes) {
          return readJoinRequest(bytes, invite, ids, connection.remoteEndpointId)
        },
        async approve(request) {
          if (pendingReceipt) {
            if (pendingReceipt.recipient !== request.recipient) throw new Error("Workspace invitation is bound to another device")
            return { ok: true as const, value: { request, decision: pendingReceipt.decision, retry: true } }
          }
          const decision = await context.waitForJoinDecision(request.personId, request.displayName || request.personId)
          assertActive()
          return decision ? { ok: true as const, value: { request, decision, retry: false } } : { ok: false as const, error: "Workspace invitation declined" }
        },
        async prepare({ request, decision, retry }) {
          if (Date.parse(invite.expiresAt) <= Date.now()) throw new Error("Workspace invitation expired before approval")
          if (request.replica === "keeper" && decision.role !== "visitor") throw new Error("Keeper requires visitor access")
          const grants = [], meshWorkspaces = []
          for (const envelope of envelopes) {
            await assertPeerAuthorityCurrent(envelope.workspaceId)
            const captured = credentials.find(item => item.workspaceId === envelope.workspaceId)
            if (canonicalizeJson(await peerStore.getWorkspaceCredential(envelope.workspaceId)) !== canonicalizeJson(captured)) {
              throw new Error("Workspace authority changed during invitation")
            }
            const route = request.routes.get(envelope.workspaceId)!
            const device = route.advertisement.payload.deviceId
            const runtime = runtimes.get(envelope.workspaceId)!
            let grant = await runtime.invitationGrant(invite.invitationId, request.personId, device, decision.role) as WorkspaceGrant | undefined
            if (!grant) {
              if (retry) throw new Error("Workspace invitation receipt is unavailable")
              const accessEpoch = await runtime.nextInvitationEpoch()
              const signing = await workspaceOwnerSigningContext(profile, envelope.workspaceId, "workspace-grant", { personId: request.personId, role: decision.role, accessEpoch })
              grant = await createWorkspaceGrant(profile, envelope.workspaceId, request.personId, decision.role, accessEpoch, signing)
              await assertSigningContextCurrent(signing)
              await assertPeerAuthorityCurrent(envelope.workspaceId)
              await runtime.recordInvitation(invite.invitationId, request.endpoint, { workspaceId: envelope.workspaceId,
                peer: { ...route, grant, ownerPublicKey: envelope.ownerPublicKey, ownerCertificates: envelope.ownerCertificates }, capabilities: workspacePeerCapabilities })
            }
            grants.push(grant)
            if (request.replica !== "keeper") {
              const known = (await runtime.peerRoutes()).filter(peer => {
                const id = peer.advertisement.payload.deviceId
                return id !== device && id !== profile.device.deviceId
              })
              meshWorkspaces.push({ ...envelope, peers: [...envelope.peers, ...known] })
            }
            const admitted = (await runtime.invitationMembers()).find(member => member.person === request.personId && member.device === device)
            if (!admitted || admitted.grant.payload.role !== decision.role) throw new Error("Workspace invitation receipt is unavailable")
            context.state.meshPeers.value = [...context.state.meshPeers.value.filter(peer => peer.workspaceId !== envelope.workspaceId || peer.deviceId !== device),
              { workspaceId: envelope.workspaceId, personId: request.personId, deviceId: device, role: admitted.grant.payload.role,
                endpoint: request.endpoint, online: true, lastSeen: new Date().toISOString(), deviceName: request.displayName }]
          }
          pendingReceipt = { recipient: request.recipient, decision }
          const approval = request.replica === "keeper"
            ? await createKeeperInvitationApproval({ workspaceId: ids[0]!, authority: await runtimes.get(ids[0]!)!.currentAuthority(),
              grant: grants[0]!, ownerPeer: routes[0]!, archiveAuthority: envelopes[0]!.scopeAuthoritySnapshot })
            : new TextEncoder().encode(JSON.stringify({ grants, meshWorkspaces }))
          expectedAcknowledgement = new Uint8Array(await crypto.subtle.digest("SHA-256", approval))
          return approval
        },
        async acknowledged(actual) {
          if (!expectedAcknowledgement || actual.length !== expectedAcknowledgement.length ||
              actual.some((byte, index) => byte !== expectedAcknowledgement![index])) throw new Error("Workspace invitation acknowledgement does not match approval")
          pendingReceipt = undefined
        },
      })
    }, findDeparture)
    context.attachLiveSession(workspacePeerSession(host, runtimes, listener), run)
    startPeerDelivery(runtimes)
    await showInviteQr(context.state, invitationUrl(context.origin(), invite))
    context.state.step.value = "workspace-host"
  } catch (error) {
    await node.close("Workspace invitation failed").catch(() => {})
    throw error
  }
}

function readJoinRequest(bytes: Uint8Array, invite: { invitationId: string; expiresAt: string }, ids: string[], endpoint: string | undefined) {
  const request = JSON.parse(new TextDecoder().decode(bytes)) as { invitationId?: string; personId?: string; displayName?: string; replica?: unknown; meshPeers?: WorkspaceMemberBundle[] }
  if (!endpoint || request.invitationId !== invite.invitationId || typeof request.personId !== "string" || !request.personId ||
    !Array.isArray(request.meshPeers) || request.meshPeers.length !== ids.length ||
    request.replica !== undefined && (request.replica !== "keeper" || ids.length !== 1) || Date.parse(invite.expiresAt) <= Date.now()) {
    throw new Error("Workspace invitation request is invalid or expired")
  }
  const routes = new Map(request.meshPeers.map(peer => [peer.advertisement?.payload.workspaceId, peer]))
  const devices = ids.map(id => {
    const route = routes.get(id)?.advertisement.payload
    if (!route || route.personId !== request.personId || route.endpoint !== endpoint || !route.deviceId) {
      throw new Error("Workspace invitation route does not match the authenticated peer")
    }
    return route.deviceId
  })
  const recipient = JSON.stringify([endpoint, request.personId, request.replica, devices])
  return { ...request, personId: request.personId, routes, recipient, endpoint }
}
