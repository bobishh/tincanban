import { BrowserWorkspaceRuntime, createPeerAdvertisement, createWorkspaceDeviceRevocation, createWorkspaceGrant, workspacePeerCapabilities,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import { createIdentityAuthorityView, profileFromIdentitySeedForDevice, publicKeyId } from "@meta-uber/mesh-identity"
import { evaluateWorkspace } from "../../src/vendor/browser-policy/tincanban_browser_policy.js"
import { openBrowserWorkspaceEngine } from "../../src/runtime/browserWorkspaceEngine"
import { readWorkspaceAdmission, readWorkspaceEngineCheckpoint } from "../../src/storageJournal"
import { peerStore } from "../../src/app/peer/peerStore"
import { useTincanban, reconcile } from "../../src/test/stateFixture"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { toBase64Url } from "../../src/domain/identity"
import { certHashDefault, createDelegatedCertificate } from "../../src/domain/proofs"

/** An actual SDK peer receives and sends signed frames; only its isolated checkpoint lives in memory. */
export async function createCausalEditorPeer(workspace: string) {
  const app = useTincanban(), owner = app.getCurrentProfile()
  if (!owner) throw new Error("Owner identity unavailable")
  const guest = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(31), "Offline editor", new Uint8Array(32).fill(32))
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor", 2)
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", userAgent: "test" })
  const guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], userAgent: "test" })
  const ownerHandshake = { workspaceId: workspace, peer: ownerPeer, capabilities: workspacePeerCapabilities }
  const guestHandshake = { workspaceId: workspace, peer: guestPeer, capabilities: workspacePeerCapabilities }
  const authority = await peerStore.getWorkspaceAuthority(workspace)
  if (!authority) throw new Error("Owner workspace authority unavailable")
  if (!await peerStore.getWorkspaceCredential(workspace)) {
    await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "fixture-peer-transport" })
  }
  const receiver = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: authority.genesisOwnerPersonId ?? authority.ownerPersonId,
    assertActive() {}, notify() {}, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unexpected owner connection") } })
  if (!receiver) throw new Error("Owner workspace engine unavailable")
  await receiver.recordInvitation("causal-editor", "guest", guestHandshake)
  const admission = await readWorkspaceAdmission(workspace)
  if (!admission?.heads.length) throw new Error("Owner workspace frontier unavailable")
  const revocation = await createWorkspaceDeviceRevocation(owner, workspace, guest.identity.personId, guest.device.deviceId,
    admission.heads, [owner.certificate])
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace)
  if (!checkpoint) throw new Error("Owner workspace checkpoint unavailable")
  const sender = await causalSender(workspace, receiver, checkpoint, guest, 2, guestHandshake, ownerHandshake)
  return { owner, guest, grant, receiver, sender, async deliver(change: Uint8Array, proof: unknown) {
    await sender.commitSignedChange(change, proof)
    await sender.flushPeer("owner")
    await reconcile()
  }, async revoke() {
    const current = await receiver.currentAuthority()
    const { currentOwner, currentEpoch: _epoch, ...evidence } = current
    await receiver.dispatch({ type: "authority", snapshot: { ...evidence, workspaceId: workspace,
      expectedCurrentOwner: currentOwner, document: [], deviceRevocations: [...evidence.deviceRevocations,
        { record: revocation.record, signer: revocation.authority }] } })
    await reconcile()
  } }
}

async function causalSender(workspace: string, receiver: NonNullable<Awaited<ReturnType<typeof openBrowserWorkspaceEngine>>>,
  checkpoint: NonNullable<Awaited<ReturnType<typeof readWorkspaceEngineCheckpoint>>>,
  profile: Awaited<ReturnType<typeof profileFromIdentitySeedForDevice>>, epoch: number,
  handshake: ReturnType<typeof makeHandshake>, ownerHandshake: ReturnType<typeof makeHandshake>, capture?: (request: Uint8Array) => void) {
  const config = JSON.parse(checkpoint.configuration)
  let row = { revision: 1, bytes: checkpoint.bytes, configuration: JSON.stringify({ ...config,
    localPerson: profile.identity.personId, localDevice: profile.device.deviceId, localAccessEpoch: epoch }) }
  const storage: WorkspaceCheckpointStore = {
    async read() { return row },
    async compareAndSet(revision, bytes) {
      if (row.revision !== revision) return false
      row = { ...row, revision: row.revision + 1, bytes }
      return true
    },
  }
  let capturing = false
  const connect = async (): Promise<MeshConnection> => ({ remoteEndpointId: "owner", async close() {},
    async acceptStream() { throw new Error("Unexpected incoming stream") },
    async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      if (capture && capturing) {
        return stream(response.promise, bytes => {
          capture(bytes)
          response.reject(new Error("Captured peer request"))
        })
      }
      const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
      void receiver.receivePeer({ remoteEndpointId: "guest", async close() {}, async openStream() { throw new Error("Unexpected stream") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    },
  })
  const sender = new BrowserWorkspaceRuntime({ workspace, policy: { evaluateWorkspace }, config, initialSnapshot: null, storage,
    blobs: { async readRange() { return undefined }, async putStream() {} }, clock: () => Date.now(),
    handshake: () => handshake, connect })
  await sender.dispatch({ type: "forgetPeerRoutes", device: profile.device.deviceId }, { project: false })
  await sender.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })
  if (capture) {
    await sender.flushPeer("owner")
    capturing = true
  }
  return sender
}

function makeHandshake(workspaceId: string, peer: Awaited<ReturnType<typeof createPeerAdvertisement>>) {
  return { workspaceId, peer, capabilities: workspacePeerCapabilities }
}

/** Read-only review evidence comes from the same authoritative SDK checkpoint as the editor. */
export async function causalEvidence(workspaceId: string) {
  const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
  if (!checkpoint) throw new Error("Causal checkpoint unavailable")
  const { evaluateWorkspaceCheckpointInWorker } = await import("../../src/runtime/workspaceEnginePolicy")
  const [review, editor] = await Promise.all([
    evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectReviewEvidence" }),
    evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditorEvidence" }),
  ])
  if (!review.reviewEvidence || !editor.editorProofs) throw new Error("Causal evidence unavailable")
  return { bytes: Uint8Array.from(review.reviewEvidence.rawDocument), decisions: review.reviewEvidence.decisions,
    authorizationEvidence: editor.editorProofs }
}

/** A second certified owner device supplies a real incoming frame after reload. */
export async function createCausalOwnerPeer(workspace: string, capture?: (request: Uint8Array) => void) {
  const owner = useTincanban().getCurrentProfile()
  if (!owner) throw new Error("Owner identity unavailable")
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
  const deviceId = await publicKeyId(publicKey)
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, deviceId, publicKey, await certHashDefault(owner.certificate))
  const { defaultStorage } = await import("../../src/storage")
  const { rootIdentityProfileState } = await import("../../src/domain/identityProfileRoot")
  const { requireIdentityAuthorityView, mergeIdentityAuthorityView } = await import("../../src/app/identity/identityAuthorityStore")
  const root = await defaultStorage.loadPersonalRoot()
  if (!root) throw new Error("Owner Identity root unavailable")
  const authorityView = await requireIdentityAuthorityView(owner.identity.personId)
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(owner.identity,
    { certificates: [...authorityView.certificates, certificate], revocations: authorityView.revocations }, await rootIdentityProfileState(root)))
  const profile = { ...owner, device: { ...owner.device, deviceId, publicKey }, certificate,
    privateKeys: { devicePrivateKey: keys.privateKey } }
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", userAgent: "test" })
  const remotePeer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "guest", userAgent: "test",
    certificates: [certificate, owner.certificate] })
  const ownerHandshake = makeHandshake(workspace, ownerPeer), remoteHandshake = makeHandshake(workspace, remotePeer)
  const receiver = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unexpected owner connection") } })
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace)
  if (!receiver || !checkpoint) throw new Error("Owner workspace engine unavailable")
  const authority = await receiver.currentAuthority()
  const sender = await causalSender(workspace, receiver, checkpoint, profile, authority.currentEpoch, remoteHandshake, ownerHandshake, capture)
  return { profile, certificates: [certificate, owner.certificate], sender }
}

/** Prepare an independent signed branch before racing other peers or faulting the receiver. */
export async function prepareIncomingItem(title: string) {
  const { executeCommand } = await import("../../src/domain/commands")
  const { signEnvelope } = await import("../../src/domain/identity")
  const { resolveSigningContext } = await import("../../src/domain/signingContext")
  const A = await import("@automerge/automerge/slim")
  const { readNativeFixtureDocument } = await import("./nativeDocument")
  const app = useTincanban()
  await app.whenReady()
  const workspaceId = app.activeWorkspace.id
  const source = await readNativeFixtureDocument(workspaceId)
  const peer = await createCausalOwnerPeer(workspaceId)
  const { identity, device, privateKeys } = peer.profile
  const signing = async (purpose: "actor-binding" | "change-proof", binding: Record<string, string | number>) =>
    resolveSigningContext({ profile: peer.profile, certificates: peer.certificates, purpose, binding, authorityRevision: "fixture-owner",
      current: async () => ({ personId: identity.personId, deviceId: device.deviceId, authorityRevision: "fixture-owner" }) })
  try {
    const column = Object.values(source.entities).find(entity => entity.kind === "column")!
    const result = await executeCommand(source, { kind: "createItem", parentId: column.id, title }, peer.profile, device.deviceId, undefined, signing)
    if (!result.ok) throw new Error(result.error.message)
    const { newDoc, receipt } = result.value
    try {
      const [change] = A.getChanges(source, newDoc)
      if (!change) throw new Error("Missing incoming item change")
      const signed = await signEnvelope(privateKeys.devicePrivateKey, { kind: "workspace-changes" as const, version: 1 as const,
        workspaceId, hashes: [receipt.changeHash], personId: identity.personId, deviceId: device.deviceId }, device.deviceId)
      await peer.sender.commitSignedChange(change, { signed, publicKey: identity.publicKey, certificates: peer.certificates })
    } finally { A.free(newDoc) }
  } finally { A.free(source) }
  return () => peer.sender.flushPeer("owner")
}

/** Capture a real SDK transmission before its first ACK for duplicate and crash tests. */
export async function pendingOwnerEdit(title: string) {
  const app = useTincanban()
  const id = app.activeWorkspace.id
  let frame: Uint8Array | undefined
  const peer = await createCausalOwnerPeer(id, bytes => { frame = bytes.slice() })
  const { profile, certificates } = peer
  const A = await import("@automerge/automerge/slim")
  const { signEnvelope } = await import("../../src/domain/identity")
  const { readNativeFixtureDocument } = await import("./nativeDocument")
  const base = await readNativeFixtureDocument(id)
  const remote = A.change(base, { message: JSON.stringify({ kind: "workspace-change-metadata", version: 1,
    personId: profile.identity.personId, deviceId: profile.device.deviceId }) }, draft => { draft.title = title })
  try {
    const change = A.getLastLocalChange(remote)!
    const signed = await signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "workspace-changes", version: 1,
      workspaceId: id, hashes: [A.decodeChange(change).hash], personId: profile.identity.personId,
      deviceId: profile.device.deviceId }, profile.device.deviceId)
    await peer.sender.commitSignedChange(change, { signed, publicKey: profile.identity.publicKey, certificates })
  } finally { A.free(remote) }
  try { await peer.sender.flushPeer("owner") } catch (error) { if (!frame) throw error }
  if (!frame) throw new Error("Peer did not transmit its signed edit")
  const owner = app.getCurrentProfile()!
  let active = true
  const receiver = await openBrowserWorkspaceEngine({ workspace: id, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() { if (!active) throw new Error("Receive session expired") }, notify() {}, handshake: () => undefined,
    connect: async () => { throw new Error("Unexpected peer connection") } })
  if (!receiver) throw new Error("Missing peer receiver")
  const original = frame
  return { id, async deliver(mode?: "forged" | "expired") {
    const packet = JSON.parse(new TextDecoder().decode(original))
    if (mode === "forged") packet.frame.proofs[0].signed.signature += "forged"
    const bytes = mode === "forged" ? new TextEncoder().encode(JSON.stringify(packet)) : original
    let acknowledged = false
    active = mode !== "expired"
    try {
      await receiver.receivePeer({ remoteEndpointId: "guest", async close() {}, async openStream() { throw new Error("Unexpected reply stream") },
        async acceptStream() { return { async readRaw() { return bytes }, async read() { return bytes },
          async send(reply) { acknowledged = JSON.parse(new TextDecoder().decode(reply)).ack === packet.id },
          async closeSend() {}, async reset() {} } } })
      if (!acknowledged) throw new Error("Peer ACK missing")
    } finally { active = true }
  } }
}
