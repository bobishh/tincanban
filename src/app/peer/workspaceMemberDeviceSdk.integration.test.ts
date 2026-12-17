import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { ref } from "vue"
import { createIdentityAuthorityView, emptyIdentityProfileState, publicKeyId } from "@meta-uber/mesh-identity"
import { createDeviceEnrollmentInvite } from "@meta-uber/mesh-pairing"
import { planSamePersonReceipt } from "@meta-uber/mesh-workspace"
import { createSamePersonWorkspaceAttestation } from "../identity/enrollment"
import { mergeIdentityAuthorityView } from "../identity/identityAuthorityStore"
import { certHashDefault, createDelegatedCertificate } from "../../domain/proofs"
import { toBase64Url } from "../../domain/identity"
import { createDeviceSyncController } from "./deviceSyncController"
import { readWorkspaceParticipants } from "./workspaceParticipants"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, workspacePeerCapabilities, workspacePayloadCapability,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant } from "../../domain/proofs"
import { readLocal, writeLocal } from "../../localDb"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceEngineCheckpoint, readWorkspaceRevisionRecord } from "../../storageJournal"
import { peerStore } from "./peerStore"
import { evaluateWorkspace } from "../../vendor/browser-policy/tincanban_browser_policy.js"

beforeAll(async () => {
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given a member device receipt and no peer catalog, when the owner lists and revokes devices, then the SDK binding remains available offline", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const owner = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspace = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Departure board" })
  const ownerRaw = await readLocal("tincanban.local_profile.v1")
  if (!ownerRaw) throw new Error("Owner profile unavailable")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest")
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
  const recipientKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
  const recipient = await publicKeyId(recipientKey)
  const certificate = await createDelegatedCertificate(guest.privateKeys.devicePrivateKey!, guest.device.deviceId,
    guest.identity.personId, recipient, recipientKey, await certHashDefault(guest.certificate))
  const view = await createIdentityAuthorityView(guest.identity, { certificates: [guest.certificate, certificate], revocations: [] },
    emptyIdentityProfileState(guest.identity.personId))
  await mergeIdentityAuthorityView(view)
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor", 2)
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", userAgent: "test" })
  const guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], userAgent: "test" })
  const ownerHandshake = { workspaceId: workspace, peer: ownerPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] }
  const guestHandshake = { workspaceId: workspace, peer: guestPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] }
  const invite = createDeviceEnrollmentInvite("receipt-endpoint", "private-secret", guest)
  const approval = await createSamePersonWorkspaceAttestation({ invite, profile: guest, recipientDeviceId: recipient,
    recipientPublicKey: recipientKey, authorityView: view, workspace: { id: workspace }, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, accessEpoch: 2, role: "editor" })
  const plan = await planSamePersonReceipt(approval, view, grant, () => {})
  await writeLocal("tincanban.local_profile.v1", ownerRaw); clearInMemoryProfileForReloadTest()
  const authority = await peerStore.getWorkspaceAuthority(workspace)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-secret" })
  const initial = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unused") } })
  if (!initial) throw new Error("Owner runtime unavailable")
  await initial.recordInvitation("guest-invite", "guest", { ...guestHandshake, capabilities: workspacePeerCapabilities })
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace), admission = await readWorkspaceAdmission(workspace)
  if (!checkpoint || !admission) throw new Error("Workspace checkpoint unavailable")
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`departure-pair-${crypto.randomUUID()}`, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("checkpoints")
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error)
  })
  const config = JSON.parse(checkpoint.configuration)
  const transaction = database.transaction("checkpoints", "readwrite"), store = transaction.objectStore("checkpoints")
  store.put({ revision: 1, bytes: checkpoint.bytes, configuration: JSON.stringify({ ...config, localPerson: guest.identity.personId,
    localDevice: guest.device.deviceId, localAccessEpoch: 2 }) }, "guest")
  await new Promise<void>((resolve, reject) => { transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error) })
  const now = Date.now()
  const receivedRevocation = Promise.withResolvers<void>()
  let awaitingRevocation = false
  const makeStore = (key: string): WorkspaceCheckpointStore => ({ supportsAuthorityCommit: true,
    read: () => new Promise((resolve, reject) => { const request = database.transaction("checkpoints").objectStore("checkpoints").get(key)
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) }),
    compareAndSet: (revision, bytes, _projection, _review, _receipt, _ack, metadata) => new Promise((resolve, reject) => {
      const tx = database.transaction("checkpoints", "readwrite"), objects = tx.objectStore("checkpoints"), read = objects.get(key)
      let matched = false
      read.onsuccess = () => { const row = read.result; matched = row.revision === revision
        if (matched) objects.put({ ...row, revision: row.revision + 1, bytes, ...(metadata ? { metadata } : {}) }, key) }
      tx.oncomplete = () => {
        if (matched && key === "guest" && metadata && awaitingRevocation) receivedRevocation.resolve()
        resolve(matched)
      }
      tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error)
    }) })
  const guestStore = makeStore("guest")
  const policy = { evaluateWorkspace }
  const blobStore = { async readRange() { return undefined }, async putStream() {} }
  const receiver = initial
  const receiverStore = (receiver as unknown as { options: { storage: WorkspaceCheckpointStore } }).options.storage
  const actualRead = receiverStore.read.bind(receiverStore)
  let reads = 0
  const race = vi.spyOn(receiverStore, "read").mockImplementation(async () => {
    const value = await actualRead()
    return value && ++reads === 2 ? { ...value, revision: "scheduling-only-revision" } : value
  })
  try {
    const controls = await (receiver as unknown as { authorityPayloads(guard: () => Promise<void>): Promise<unknown[]> }).authorityPayloads(async () => {})
    expect(controls).toHaveLength(1)
  } finally { race.mockRestore() }
  reads = 0
  const changed = vi.spyOn(receiverStore, "read").mockImplementation(async () => {
    const value = await actualRead()
    if (!value) return value
    reads++
    if (reads === 2) return { ...value, revision: "different-revision" }
    if (reads >= 3) return { ...value, configuration: JSON.stringify({ ...JSON.parse(value.configuration!), localAccessEpoch: 999 }) }
    return value
  })
  try {
    await expect((receiver as unknown as { authorityPayloads(guard: () => Promise<void>): Promise<unknown[]> }).authorityPayloads(async () => {}))
      .rejects.toThrow(/authority changed/i)
  } finally { changed.mockRestore() }
  const connect = async (): Promise<MeshConnection> => ({ remoteEndpointId: "owner", async close() {}, async acceptStream() { throw new Error("Unused") },
    async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
      void receiver.receivePeer({ remoteEndpointId: "guest", async close() {}, async openStream() { throw new Error("Unused") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    } })
  const deliveryErrors: unknown[] = []
  const sender = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: guestStore,
    blobs: blobStore, clock: () => now, handshake: () => guestHandshake, connect, onError: error => deliveryErrors.push(error) })
  const ownerErrors: unknown[] = []
  const ownerOptions = (receiver as unknown as { options: { connect: (endpoint: string) => Promise<MeshConnection>; onError?: (error: unknown) => void } }).options
  ownerOptions.onError = error => { ownerErrors.push(error) }
  ownerOptions.connect = async () => ({ remoteEndpointId: "guest", async close() {}, async acceptStream() { throw new Error("Unused") },
    async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
      void sender.receivePeer({ remoteEndpointId: "owner", async close() {}, async openStream() { throw new Error("Unused") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    } })
  await sender.dispatch({ type: "forgetPeerRoutes", device: guest.device.deviceId }, { project: false })
  await sender.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })
  await sender.probePeer("owner")
  const admittedRoute = await receiverStore.read()
  await sender.probePeer("owner")
  expect((await receiverStore.read())?.revision).toBe(admittedRoute?.revision)
  await sender.recordSamePersonApproval(plan)
  const [proof] = await sender.samePersonMemberProofs(guest.identity.personId)
  if (!proof) throw new Error("Donor receipt unavailable")
  await sender.sendPeerPayload("owner", { type: "workspace-same-person-receipt", proof })
  expect(deliveryErrors.map(String)).toEqual([])
  const received = await receiver.samePersonMemberProofs(guest.identity.personId)
  expect(received.map(item => item.approval.payload.recipientDeviceId)).toContain(recipient)
  expect(await peerStore.listPeers(workspace)).toEqual([])
  const participants = await readWorkspaceParticipants(workspace)
  expect(participants).toHaveLength(2)
  expect(participants).toContainEqual({ personId: owner.identity.personId, role: "owner" })
  expect(participants).toContainEqual({ personId: guest.identity.personId, role: "editor" })
  clearInMemoryProfileForReloadTest()
  const reopened = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => undefined, connect: async () => { throw new Error("No network") } })
  if (!reopened) throw new Error("Owner runtime unavailable after reopen")
  expect((await reopened.samePersonMemberProofs(guest.identity.personId)).map(item => item.approval.payload.recipientDeviceId)).toContain(recipient)
  expect(await peerStore.listPeers(workspace)).toEqual([])
  const controller = createDeviceSyncController({ origin: () => "http://localhost", activeWorkspaceId: () => workspace,
    availableWorkspaces: ref([{ id: workspace, title: "Departure board" }]) })
  expect(await controller.admittedDevices(workspace, guest.identity.personId)).toContainEqual({ person: guest.identity.personId, device: recipient })
  expect(await controller.removableDeviceWorkspaces(guest.identity.personId, recipient)).toEqual([{ id: workspace, title: "Departure board" }])
  const guestCheckpoint = await guestStore.read()
  if (!guestCheckpoint) throw new Error("Member checkpoint unavailable")
  await controller.removeDevice(guest.identity.personId, recipient, [workspace])
  expect(await controller.admittedDevices(workspace, guest.identity.personId)).not.toContainEqual({ person: guest.identity.personId, device: recipient })
  expect(await receiver.peerEndpoints()).toContain("guest")
  const ownerBeforeTick = await receiverStore.read()
  if (!ownerBeforeTick) throw new Error("Owner checkpoint unavailable")
  const scheduled = JSON.parse(evaluateWorkspace(ownerBeforeTick.configuration!, "null", ownerBeforeTick.bytes,
    JSON.stringify({ type: "dispatch", event: { type: "tickPeers" } }), Date.now())) as { effects: Array<{ type: string }> }
  expect(scheduled.effects.map(effect => effect.type)).toContain("sendPeerPayload")
  awaitingRevocation = true
  await receiver.dispatch({ type: "tickPeers" }, { project: false })
  await receivedRevocation.promise
  expect((await sender.currentAuthority()).deviceRevocations).toEqual(expect.arrayContaining([
    expect.objectContaining({ record: expect.objectContaining({ payload: expect.objectContaining({
      personId: guest.identity.personId, deviceId: recipient,
    }) }) }),
  ]))
  expect(ownerErrors.map(String)).toEqual([])
  const donorCheckpoint = await guestStore.read()
  await sender.pullPeerPayload("owner")
  expect((await guestStore.read())?.bytes).toBe(donorCheckpoint?.bytes)
  const recipientProfile = { ...guest, device: { ...guest.device, deviceId: recipient, publicKey: recipientKey },
    certificate, privateKeys: { ...guest.privateKeys, devicePrivateKey: keys.privateKey } }
  const recipientPeer = await createPeerAdvertisement(recipientProfile, { workspaceId: workspace, endpoint: "recipient", grant,
    certificates: [certificate, guest.certificate], ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], userAgent: "test" })
  const after = await readWorkspaceEngineCheckpoint(workspace)
  if (!after) throw new Error("Owner checkpoint unavailable after revocation")
  const { evaluateWorkspaceCheckpointInWorker } = await import("../../runtime/workspaceEnginePolicy")
  const notice = await evaluateWorkspaceCheckpointInWorker(after.configuration, null, after.bytes,
    { type: "inspectPeerAccessNotice", endpoint: "recipient", handshake: { workspaceId: workspace, peer: recipientPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] } }) as
    { peerAccessNotice?: { deviceRevocations?: Array<{ record: { payload: { personId: string; deviceId: string } } }> } }
  expect(notice.peerAccessNotice?.deviceRevocations?.map(item => item.record.payload)).toContainEqual(expect.objectContaining({
    personId: guest.identity.personId, deviceId: recipient,
  }))
  const targetTx = database.transaction("checkpoints", "readwrite"), targetStore = targetTx.objectStore("checkpoints")
  targetStore.put({ ...guestCheckpoint, revision: 1, configuration: JSON.stringify({ ...config, localPerson: guest.identity.personId,
    localDevice: recipient, localAccessEpoch: 2 }) }, "recipient")
  await new Promise<void>((resolve, reject) => { targetTx.oncomplete = () => resolve(); targetTx.onerror = () => reject(targetTx.error) })
  const notices: unknown[] = []
  const probeErrors: unknown[] = []
  let rejectNotice = false
  const target = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: makeStore("recipient"), blobs: blobStore,
    clock: () => now, handshake: () => ({ workspaceId: workspace, peer: recipientPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] }),
    onPeerContact() {}, onError: error => { probeErrors.push(error) }, onPeerAccessNotice: async value => {
      if (rejectNotice) throw new Error("Notice projection interrupted")
      notices.push(value)
    },
    connect: async () => ({ remoteEndpointId: "guest", async close() {}, async acceptStream() { throw new Error("Unused") },
      async openStream() {
        const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
        const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
          async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
        })
        const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
        void sender.receivePeer({ remoteEndpointId: "recipient", async close() {}, async openStream() { throw new Error("Unused") },
          async acceptStream() { return server } }).catch(response.reject)
        return client
      } }) })
  await target.dispatch({ type: "forgetPeerRoutes", device: owner.device.deviceId }, { project: false })
  await target.dispatch({ type: "peerRoute", endpoint: "guest", handshake: guestHandshake }, { project: false })
  expect(await target.peerEndpoints()).toEqual(["guest"])
  await (target as unknown as { probeRoutes(): Promise<void> }).probeRoutes()
  expect(notices).toEqual([notice.peerAccessNotice])
  rejectNotice = true
  await (target as unknown as { probeRoutes(): Promise<void> }).probeRoutes()
  expect(probeErrors.map(String)).toContain("Error: Notice projection interrupted")
  const { authorityFromCredential } = await import("./peerStore")
  const { localWorkspaceAdmissionAuthority } = await import("../../runtime/changeAuthorization")
  const { workspaceAdmissionKey } = await import("../../runtime/authorityFingerprint")
  const currentAuthority = await peerStore.getWorkspaceAuthority(workspace)
  const targetCredential = { ...authority, localGrant: grant, transportSecret: "test-secret" }
  const targetAuthority = authorityFromCredential(targetCredential)
  await peerStore.compareAndSetVerifiedWorkspaceAuthority(currentAuthority, targetAuthority)
  await peerStore.putWorkspaceCredentialProjection(targetCredential)
  const fingerprint = (await localWorkspaceAdmissionAuthority({ id: workspace, ownerPersonId: owner.identity.personId },
    { authority: targetAuthority, invalid: false })).fingerprint
  const configuration = JSON.stringify({ ...config, localPerson: guest.identity.personId, localDevice: recipient, localAccessEpoch: 2 })
  const saved = await readWorkspaceRevisionRecord(workspace)
  if (!saved) throw new Error("Workspace revision unavailable")
  const journal = await openWorkspaceJournal(), reset = journal.transaction("revisions", "readwrite"), resetDone = new Promise<void>((resolve, reject) => {
    reset.oncomplete = () => resolve(); reset.onerror = () => reject(reset.error)
  })
  reset.objectStore("revisions").put({ ...saved, revision: crypto.randomUUID(), recoveryPending: false,
    authorityIntent: undefined, projectionOwner: owner.identity.personId, editorHeads: admission.heads,
    workspaceEngine: { ...checkpoint, bytes: guestCheckpoint.bytes, configuration, authorityFingerprint: fingerprint },
    admissionKey: workspaceAdmissionKey(JSON.parse(configuration), fingerprint) })
  await resetDone
  const { adoptPeerAccessNotice } = await import("./workspaceOwnerRevocation")
  await expect(adoptPeerAccessNotice({ workspaceId: workspace, profile: recipientProfile,
    notice: { revocations: [], deviceRevocations: [], departures: [] }, assertActive() {} })).rejects.toThrow()
  await adoptPeerAccessNotice({ workspaceId: workspace, profile: recipientProfile, notice: notices[0], assertActive() {} })
  const retired = await readWorkspaceRevisionRecord(workspace)
  expect(retired?.recoveryPending).toBe(false)
  expect(retired?.admissionKey).toBeUndefined()
  database.close()
}, 30_000)
