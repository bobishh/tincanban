import type { OwnerReconnectTransport } from "@meta-uber/mesh-runtime/ownerReconnect"
import type { OwnerReconnectAuthenticatedPeer, OwnerReconnectSourceState, VerifiedOwnerReconnectWorkspace } from "@meta-uber/mesh-workspace"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import { canonicalizeJson, isCurrentIdentityProfile, type LocalProfile } from "../domain/identity"
import { localWorkspaceAdmissionAuthority } from "../runtime/changeAuthorization"
import { getReplicaConfigurations, setReplicaPreference } from "./rusty/privateReplicaRepository"
import { assertReplicaCredentialsUnfrozen } from "./rusty/replicaCredentialFreeze"
import { parseReplicaConfig } from "./rusty/blindReplicaConfig"
import { verifyBoardStorageAccess } from "./rusty/workspaceRustyAccess"
import { peerStore } from "./peer/peerStore"
import type { WorkspaceSyncStore } from "./peer/workspaceSyncStore"
import { readLocal, writeLocal } from "../localDb"
import { withLocalStateWriteLock } from "../localStateLock"
import { readStoredWorkspaceSummary } from "../runtime/workspaceDocumentWorkerClient"
import type { OwnerReconnectPort } from "./peer/ownerReconnectPort"
import type { MeshWorkspaceEnvelope } from "./peer/workspaceConnectionState"
import { openInvitationReplica, syncApprovedWorkspaces } from "../runtime/workspaceInvitation"
import { workspaceChatPayloads } from "./peer/workspacePeerMetadata"

const receiptPrefix = "tincanban.owner-reconnect-receipt.v1:"

type OwnerReconnectReceipt = { version: 1; invitationId: string; workspaceId: string; offerDigest: string }

async function prepareOwnerReplicaConfig(profile: LocalProfile, workspaceId: string,
  verified: VerifiedOwnerReconnectWorkspace) {
  if (!verified.replicaConfig) return
  if (verified.ownerStorageProof?.authorization.payload.version !== 2) throw new Error("Verified owner storage proof is unavailable")
  const incoming = parseReplicaConfig(JSON.stringify({ ...verified.replicaConfig, purpose: "workspace", cursor: 0, lastUploaded: "" }))
  if (incoming.workspaceId !== workspaceId || incoming.boardAccess) throw new Error("Verified owner storage configuration is invalid")
  const current = await getReplicaConfigurations(profile.identity.personId)
  const existing = current.find(config => config.workspaceId === workspaceId && !config.removalPending)
  const comparable = (config: typeof incoming) => Object.fromEntries(Object.entries(config)
    .filter(([key]) => !["cursor", "lastUploaded", "preferenceRevision", "boardAccess"].includes(key)))
  if (existing) {
    if (existing.boardAccess || canonicalizeJson(comparable(existing)) !== canonicalizeJson(comparable(incoming))) {
      throw new Error("Existing board storage settings conflict with this verified owner connection")
    }
  } else {
    await assertReplicaCredentialsUnfrozen(profile.identity.personId, incoming)
  }
  return { incoming, hasExisting: existing !== undefined }
}

function requireSourceGrant(value: unknown, workspaceId: string, personId: string): WorkspaceGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Current participant grant is unavailable")
  const grant = value as WorkspaceGrant
  if (grant.payload?.kind !== "workspace-grant" || grant.payload.version !== 1 ||
      grant.payload.workspaceId !== workspaceId || grant.payload.personId !== personId ||
      (grant.payload.role !== "editor" && grant.payload.role !== "visitor") ||
      typeof grant.signature !== "string" || typeof grant.signerKeyId !== "string") {
    throw new Error("Current participant grant is unavailable")
  }
  return grant
}
type ParticipantBoard = {
  credential: NonNullable<Awaited<ReturnType<typeof peerStore.getWorkspaceCredential>>>
  authority: NonNullable<Awaited<ReturnType<typeof peerStore.getWorkspaceAuthority>>>
  grant: WorkspaceGrant
  title: string
}
type ParticipantStorage = Pick<OwnerReconnectSourceState, "replicaConfig" | "ownerStorageProof" | "scopeAuthoritySnapshot">

export async function expectedOwnerForReconnect(input: { workspaceId: string }): Promise<{ personId: string; publicKey: string }> {
  const [credential, authority] = await Promise.all([
    peerStore.getWorkspaceCredential(input.workspaceId), peerStore.getWorkspaceAuthority(input.workspaceId),
  ])
  if (!credential || !authority || credential.workspaceId !== input.workspaceId || authority.workspaceId !== input.workspaceId ||
      credential.ownerPersonId !== authority.ownerPersonId || credential.ownerPublicKey !== authority.ownerPublicKey) {
    throw new Error("Saved board owner authority is unavailable")
  }
  return { personId: credential.ownerPersonId, publicKey: credential.ownerPublicKey }
}

export async function readOwnerReconnectSource(input: {
  profile: LocalProfile
  peer: OwnerReconnectAuthenticatedPeer
  workspaceId: string
  endpoint: string
  title: string
  mesh: Pick<OwnerReconnectPort, "invitationPayload" | "createGuestAdvertisements">
  ensureCurrent(): void | Promise<void>
}): Promise<OwnerReconnectSourceState> {
  const { profile, peer, workspaceId, endpoint, mesh, ensureCurrent } = input
  await ensureCurrent()
  const [credential, authority, summary] = await Promise.all([
    peerStore.getWorkspaceCredential(workspaceId), peerStore.getWorkspaceAuthority(workspaceId), readStoredWorkspaceSummary(workspaceId),
  ])
  if (!summary || summary.id !== workspaceId || !credential || !authority ||
      credential.ownerPersonId !== authority.ownerPersonId || credential.ownerPublicKey !== authority.ownerPublicKey ||
      summary.ownerPersonId !== authority.ownerPersonId || peer.workspaceId !== workspaceId || peer.personId !== authority.ownerPersonId) {
    throw new Error("Current board authority does not match this copy")
  }
  const grant = requireSourceGrant(credential.localGrant, workspaceId, profile.identity.personId)
  const board = { credential, authority, grant, title: input.title.trim().slice(0, 512) || "Untitled board" }
  const [storage, authorization, [meshEnvelope], [advertisement]] = await Promise.all([
    readParticipantStorage(input, board), localWorkspaceAdmissionAuthority(summary),
    mesh.invitationPayload([workspaceId], [grant]), mesh.createGuestAdvertisements([workspaceId], endpoint, profile),
  ])
  if (!meshEnvelope || !advertisement) throw new Error("Current board mesh connection is unavailable")
  await ensureCurrent()
  return { title: board.title, workspaceAuthority: authorization.authority, meshEnvelope, grant,
    sourcePeer: { ...advertisement, grant, ownerPublicKey: meshEnvelope.ownerPublicKey,
      ownerCertificates: meshEnvelope.ownerCertificates as DeviceCertificate[] },
    scopeAuthoritySnapshot: authority.scopeAuthoritySnapshot ?? storage.scopeAuthoritySnapshot,
    ...(storage.replicaConfig ? { replicaConfig: storage.replicaConfig, ownerStorageProof: storage.ownerStorageProof } : {}) }
}

export async function openOwnerReconnectSource(input: { source: OwnerReconnectSourceState; profile: LocalProfile;
  store: WorkspaceSyncStore; signal: AbortSignal }) {
  const { source, profile, store, signal } = input
  const chat = workspaceChatPayloads(source.meshEnvelope.workspaceId, store, true)
  return openInvitationReplica({ envelope: source.meshEnvelope as MeshWorkspaceEnvelope, profile, peer: source.sourcePeer,
    assertActive: () => assertTransferActive(profile, signal),
    payload: { readPeerPayload: () => chat.read(), receivePeerPayload: chat.receive } })
}

function assertTransferActive(profile: LocalProfile, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!isCurrentIdentityProfile(profile)) throw new Error("Owner reconnect Identity changed")
}

async function readParticipantStorage(input: Parameters<typeof readOwnerReconnectSource>[0], board: ParticipantBoard): Promise<ParticipantStorage> {
  const role = board.grant.payload.role as "editor" | "visitor"
  const config = (await getReplicaConfigurations(input.profile.identity.personId))
    .find(value => value.workspaceId === input.workspaceId && !value.removalPending)
  if (!config) return { scopeAuthoritySnapshot: board.authority.scopeAuthoritySnapshot }
  const { boardAccess } = config
  if (!boardAccess) throw new Error("Owner storage access is unavailable on this participant copy")
  await verifyBoardStorageAccess(config, input.workspaceId, board.authority, role,
    input.profile.identity.personId, input.profile.identity.publicKey)
  const access = boardAccess.authorization.payload
  const grant = requireSourceGrant(access.workspaceGrant, input.workspaceId, input.profile.identity.personId)
  assertGrantMatchesBoard(access.ownerPersonId, grant, board.credential, input.workspaceId)
  if (!config.writeToken) throw new Error("This read-only copy does not contain the owner storage configuration needed to reconnect")
  const replicaConfig = parseReplicaConfig(JSON.stringify({
    purpose: "workspace", origin: access.connection.origin, scopeId: access.connection.scopeId,
    servicePublicKey: access.connection.servicePublicKey, readToken: access.connection.readToken,
    writeToken: config.writeToken, policyRevision: access.connection.policyRevision,
    workspaceId: input.workspaceId, keyEpoch: config.keyEpoch, contentKey: access.connection.contentKey,
    ...(config.historicalContentKeys ? { historicalContentKeys: config.historicalContentKeys } : {}),
    ...(config.historicalContentKeyVariants ? { historicalContentKeyVariants: config.historicalContentKeyVariants } : {}),
    ...(access.connection.client ? { client: access.connection.client } : {}),
    ...(access.connection.clientBuild ? { clientBuild: access.connection.clientBuild } : {}),
    cursor: 0, lastUploaded: "",
  }))
  if (replicaConfig.workspaceId !== input.workspaceId || replicaConfig.boardAccess) {
    throw new Error("Owner storage configuration changed during reconnect preparation")
  }
  return { replicaConfig,
    ownerStorageProof: { authorization: boardAccess.authorization, certificates: boardAccess.certificates },
    scopeAuthoritySnapshot: access.scopeAuthority ?? board.authority.scopeAuthoritySnapshot }
}

function assertGrantMatchesBoard(ownerPersonId: string, grant: WorkspaceGrant,
  credential: ParticipantBoard["credential"], workspaceId: string): void {
  if (ownerPersonId !== credential.ownerPersonId || canonicalizeJson(grant) !== canonicalizeJson(credential.localGrant) ||
      grant.payload.workspaceId !== workspaceId) throw new Error("Current participant access does not match the signed board grant")
}

export async function persistVerifiedOwnerReconnect(input: {
  invitationId: string
  profile: LocalProfile
  store: WorkspaceSyncStore
  workspaceId: string
  verified: VerifiedOwnerReconnectWorkspace
  mesh: Pick<OwnerReconnectPort, "prepareInvitation" | "createGuestAdvertisements">
  transport: OwnerReconnectTransport
  ensureCurrent(): void | Promise<void>
}): Promise<void> {
  const { invitationId, workspaceId, verified, profile, store } = input
  if (verified.workspaceId !== workspaceId || !verified.offerDigest || !invitationId) {
    throw new Error("Verified board response is not bound to this reconnect")
  }
  const receiptKey = `${receiptPrefix}${profile.identity.personId}:${invitationId}`
  await withLocalStateWriteLock(receiptKey, async () => {
    const rawReceipt = await readLocal(receiptKey)
    if (rawReceipt !== null) {
      let receipt: OwnerReconnectReceipt
      try { receipt = JSON.parse(rawReceipt) as OwnerReconnectReceipt }
      catch { throw new Error("Saved owner reconnect receipt is invalid") }
      if (receipt.version !== 1 || receipt.invitationId !== invitationId || receipt.workspaceId !== workspaceId ||
          receipt.offerDigest !== verified.offerDigest) {
        throw new Error("This reconnect link was already used for a different board state")
      }
      return
    }
    await input.ensureCurrent()
    const storage = await prepareOwnerReplicaConfig(profile, workspaceId, verified)
    const { connection, localEndpointId, signal } = input.transport
    const assertActive = () => assertTransferActive(profile, signal)
    const envelope = verified.meshEnvelope as MeshWorkspaceEnvelope
    await input.ensureCurrent()
    const invitation = await input.mesh.prepareInvitation([envelope], [workspaceId], profile, [])
    await invitation.install()
    const ensureOwner = async () => {
      await input.ensureCurrent()
      const authority = await peerStore.getWorkspaceAuthority(workspaceId)
      if (authority?.ownerPersonId !== profile.identity.personId || authority.ownerPublicKey !== profile.identity.publicKey) {
        throw new Error("The board owner changed during reconnect; use its current owner Identity")
      }
    }
    const advertisements = await input.mesh.createGuestAdvertisements([workspaceId], localEndpointId, profile)
    await syncApprovedWorkspaces({ profile, connection, advertisements, grants: [], chat: store, assertActive,
      invite: { issuerEndpoint: verified.sourceEndpointId, issuerDeviceId: verified.sourceDeviceId },
      envelopes: [{ ...envelope, peers: [verified.sourcePeer, ...envelope.peers] }], guard: ensureOwner })
    await ensureOwner()
    if (!store.recordVerifiedOwnerWorkspace) throw new Error("Owner board catalog is unavailable")
    await store.recordVerifiedOwnerWorkspace(workspaceId)
    await input.ensureCurrent()
    if (storage && !storage.hasExisting) await setReplicaPreference(profile.identity.personId, storage.incoming)
    await input.ensureCurrent()
    await store.activate(workspaceId)
    const receipt: OwnerReconnectReceipt = { version: 1, invitationId, workspaceId, offerDigest: verified.offerDigest }
    await writeLocal(receiptKey, JSON.stringify(receipt))
    await input.ensureCurrent()
  })
}
