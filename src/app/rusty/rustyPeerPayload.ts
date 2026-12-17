import { canonicalizeJson, type LocalProfile } from "../../domain/identity"
import type { WorkspaceMemberBundle, WorkspacePayloadPeer, SendWorkspacePayload } from "@meta-uber/mesh-workspace"
import type { WorkspaceGrant } from "../../domain/model"
import type { PeerStore } from "../peer/peerStore"
import { readWorkspaceParticipantGrant } from "../peer/workspaceParticipants"
import { authorizeIdentityDataDevice } from "@meta-uber/mesh-identity"
import { requireIdentityAuthorityView } from "../identity/identityAuthorityStore"
import { getReplicaConfigurations, privateReplicaBinding } from "./privateReplicaRepository"
import { createBoardStorageAccess, receiveBoardStorageAccess, selectBoardStorageAccess, verifyBoardStorageAccess } from "./workspaceRustyAccess"
import type { BlindReplicaConfig } from "../../product-replica/config"

type Input = { workspaceId: string; profile: LocalProfile; peers: PeerStore; guard: () => Promise<void> }
type Prepared = { authority: string; grant: string; publicKey: string; bindings: string[]; configs: BlindReplicaConfig[] }

/** SDK calls these only for a peer whose signed handshake has already been verified. */
export function createRustyPeerPayload({ workspaceId, profile, peers, guard }: Input) {
  const staged = new Map<string, Prepared>()
  const key = (peer: WorkspacePayloadPeer) => `${peer.person}\0${peer.device}`
  async function current(peer: WorkspacePayloadPeer) {
    await guard()
    const [credential, authority] = await Promise.all([
      peers.getWorkspaceCredential(workspaceId), peers.getWorkspaceAuthority(workspaceId),
    ])
    await guard()
    if (!credential || !authority) {
      throw new Error("Workspace peer or authority is unavailable")
    }
    const bundle = peer.member as WorkspaceMemberBundle | undefined
    if (!bundle?.grant || !bundle.publicKey || bundle.advertisement?.payload.personId !== peer.person ||
        bundle.advertisement.payload.deviceId !== peer.device || bundle.advertisement.payload.workspaceId !== workspaceId) {
      throw new Error("Workspace peer membership is unavailable")
    }
    const grant = await readWorkspaceParticipantGrant(workspaceId, peer.person, bundle.grant)
    await guard()
    if (!grant || canonicalizeJson(grant) !== canonicalizeJson(bundle.grant) || !["editor", "visitor"].includes(grant.payload.role)) {
      throw new Error("Workspace peer membership changed")
    }
    return { authority, credential, grant, publicKey: bundle.publicKey }
  }
  async function assertOwnerDevice() {
    const view = await requireIdentityAuthorityView(profile.identity.personId)
    if (await authorizeIdentityDataDevice(view, profile.device.deviceId) !== profile.device.publicKey) throw new Error("Rusty owner device is not active")
  }
  async function prepare(peer: WorkspacePayloadPeer): Promise<void> {
    staged.delete(key(peer))
    await guard()
    const owner = await peers.getWorkspaceAuthority(workspaceId)
    await guard()
    if (!owner || owner.ownerPersonId !== profile.identity.personId || owner.ownerPublicKey !== profile.identity.publicKey ||
        peer.person === owner.ownerPersonId) return
    const before = await current(peer)
    if (before.authority.ownerPersonId !== profile.identity.personId || before.authority.ownerPublicKey !== profile.identity.publicKey) return
    await assertOwnerDevice()
    const configs = (await getReplicaConfigurations(profile.identity.personId)).filter(config => config.workspaceId === workspaceId && !config.removalPending && !config.boardAccess)
    const bindings = configs.map(config => privateReplicaBinding(profile.identity.personId, config))
    const result: BlindReplicaConfig[] = []
    let failure: unknown
    for (const config of configs) {
      await guard()
      try {
        const access = await createBoardStorageAccess(profile, config, before.grant as WorkspaceGrant, before.publicKey,
          async () => (await current(peer)).authority, guard)
        const selected = selectBoardStorageAccess(access, config.writeToken, before.grant.payload.role as "editor" | "visitor")
        if (selected) result.push(selected)
      } catch (error) { await guard(); failure ??= error }
    }
    const after = await current(peer)
    const saved = (await getReplicaConfigurations(profile.identity.personId)).filter(config => config.workspaceId === workspaceId && !config.removalPending && !config.boardAccess)
    await guard()
    if (canonicalizeJson(before.authority) !== canonicalizeJson(after.authority) || canonicalizeJson(before.grant) !== canonicalizeJson(after.grant) ||
        canonicalizeJson(bindings) !== canonicalizeJson(saved.map(config => privateReplicaBinding(profile.identity.personId, config)))) {
      throw new Error("Workspace access changed while preparing Rusty capability")
    }
    staged.set(key(peer), { authority: canonicalizeJson(after.authority), grant: canonicalizeJson(after.grant), publicKey: after.publicKey, bindings, configs: result })
    if (failure) throw failure
  }
  async function read(peer: WorkspacePayloadPeer): Promise<unknown[]> {
    await guard()
    const prepared = staged.get(key(peer))
    if (!prepared) return []
    const state = await current(peer)
    const view = await requireIdentityAuthorityView(profile.identity.personId)
    if (await authorizeIdentityDataDevice(view, profile.device.deviceId) !== profile.device.publicKey) throw new Error("Rusty owner device is not active")
    const configs = (await getReplicaConfigurations(profile.identity.personId)).filter(config => config.workspaceId === workspaceId && !config.removalPending && !config.boardAccess)
    if (prepared.authority !== canonicalizeJson(state.authority) || prepared.grant !== canonicalizeJson(state.grant) || prepared.publicKey !== state.publicKey ||
        canonicalizeJson(prepared.bindings) !== canonicalizeJson(configs.map(config => privateReplicaBinding(profile.identity.personId, config)))) {
      staged.delete(key(peer)); return []
    }
    for (const config of prepared.configs) await verifyBoardStorageAccess(config, workspaceId, state.authority, state.grant.payload.role as "editor" | "visitor", peer.person, state.publicKey)
    await guard()
    return prepared.configs.length ? [{ kind: "workspace-rusty-access", version: 1, workspaceId, connections: structuredClone(prepared.configs) }] : []
  }
  async function receive(peer: WorkspacePayloadPeer, payload: unknown, ensureCurrent: () => Promise<void>): Promise<boolean> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || (payload as { kind?: unknown }).kind !== "workspace-rusty-access") return false
    const value = payload as { version?: unknown; workspaceId?: unknown; connections?: unknown }
    if (value.version !== 1 || value.workspaceId !== workspaceId) throw new Error("Rusty payload workspace mismatch")
    await guard(); await ensureCurrent()
    const [credential, authority] = await Promise.all([peers.getWorkspaceCredential(workspaceId), peers.getWorkspaceAuthority(workspaceId)])
    if (!credential || !authority || peer.person !== authority.ownerPersonId) throw new Error("Rusty payload requires current workspace owner")
    const grant = await readWorkspaceParticipantGrant(workspaceId, profile.identity.personId, credential.localGrant as WorkspaceGrant | undefined)
    if (!grant || !["editor", "visitor"].includes(grant.payload.role)) throw new Error("Current workspace membership is unavailable")
    await receiveBoardStorageAccess(profile.identity.personId, workspaceId, authority, grant.payload.role as "editor" | "visitor", value.connections,
      async () => { await guard(); await ensureCurrent() }, profile.identity.publicKey)
    await guard(); await ensureCurrent()
    return true
  }
  return { prepare, read, receive,
    readPeerPayload: read,
    sendPeerPayload: async (peer: WorkspacePayloadPeer, send: SendWorkspacePayload) => {
      let failure: unknown
      try { await prepare(peer) } catch (error) { await guard(); failure = error }
      for (const payload of await read(peer)) await send(payload, async () => {
        const currentPayloads = await read(peer)
        if (!currentPayloads.some(value => canonicalizeJson(value) === canonicalizeJson(payload))) throw new Error("Rusty capability changed before delivery")
      })
      if (failure) throw failure
    },
    receivePeerPayload: async (peer: WorkspacePayloadPeer, payload: unknown, ensureCurrent: () => Promise<void>) => { await receive(peer, payload, ensureCurrent) },
  }
}
