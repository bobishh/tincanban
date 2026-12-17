import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, createWorkspaceDeparture, createWorkspaceDeviceRevocation, workspacePeerCapabilities,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant } from "../../domain/proofs"
import { readLocal, writeLocal } from "../../localDb"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { readWorkspaceAdmission, readWorkspaceEngineCheckpoint } from "../../storageJournal"
import { peerStore } from "./peerStore"
import { evaluateWorkspace } from "../../vendor/browser-policy/tincanban_browser_policy.js"

beforeAll(async () => {
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given a pending signed departure, when receiver storage fails then recovers, both SDK checkpoints commit before ACK", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const owner = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspace = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Departure board" })
  const ownerRaw = await readLocal("tincanban.local_profile.v1")
  if (!ownerRaw) throw new Error("Owner profile unavailable")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest")
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor", 2)
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", userAgent: "test" })
  const guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], userAgent: "test" })
  const ownerHandshake = { workspaceId: workspace, peer: ownerPeer, capabilities: workspacePeerCapabilities }
  const guestHandshake = { workspaceId: workspace, peer: guestPeer, capabilities: workspacePeerCapabilities }
  await writeLocal("tincanban.local_profile.v1", ownerRaw); clearInMemoryProfileForReloadTest()
  const authority = await peerStore.getWorkspaceAuthority(workspace)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-secret" })
  const initial = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unused") } })
  if (!initial) throw new Error("Owner runtime unavailable")
  await initial.recordInvitation("guest-invite", "guest", guestHandshake)
  await initial.dispatch({ type: "peerRoute", endpoint: "guest", handshake: guestHandshake }, { project: false })
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace), admission = await readWorkspaceAdmission(workspace)
  if (!checkpoint || !admission) throw new Error("Workspace checkpoint unavailable")
  expect(await initial.peerRoutes()).toEqual([guestPeer])
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`departure-pair-${crypto.randomUUID()}`, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("checkpoints")
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error)
  })
  const config = JSON.parse(checkpoint.configuration)
  const transaction = database.transaction("checkpoints", "readwrite"), store = transaction.objectStore("checkpoints")
  store.put({ revision: 1, bytes: checkpoint.bytes, configuration: checkpoint.configuration }, "owner")
  store.put({ revision: 1, bytes: checkpoint.bytes, configuration: JSON.stringify({ ...config, localPerson: guest.identity.personId,
    localDevice: guest.device.deviceId, localAccessEpoch: 2 }) }, "guest")
  await new Promise<void>((resolve, reject) => { transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error) })
  let failOwner = false, now = Date.now()
  const makeStore = (key: string): WorkspaceCheckpointStore => ({ supportsAuthorityCommit: true,
    read: () => new Promise((resolve, reject) => { const request = database.transaction("checkpoints").objectStore("checkpoints").get(key)
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) }),
    compareAndSet: (revision, bytes, _projection, _review, _receipt, _ack, metadata) => new Promise((resolve, reject) => {
      if (key === "owner" && metadata && failOwner) { failOwner = false; reject(new Error("Injected receiver storage failure")); return }
      const tx = database.transaction("checkpoints", "readwrite"), objects = tx.objectStore("checkpoints"), read = objects.get(key)
      let matched = false
      read.onsuccess = () => { const row = read.result; matched = row.revision === revision
        if (matched) objects.put({ ...row, revision: row.revision + 1, bytes, ...(metadata ? { metadata } : {}) }, key) }
      tx.oncomplete = () => resolve(matched); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error)
    }) })
  const ownerStore = makeStore("owner"), guestStore = makeStore("guest")
  const policy = { evaluateWorkspace }
  const blobStore = { async readRange() { return undefined }, async putStream() {} }
  const receiver = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: ownerStore,
    blobs: blobStore, clock: () => now, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unused") } })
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
  const sender = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: guestStore,
    blobs: blobStore, clock: () => now, handshake: () => guestHandshake, connect })
  await sender.dispatch({ type: "forgetPeerRoutes", device: guest.device.deviceId }, { project: false })
  await sender.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })
  const signed = await createWorkspaceDeparture(guest, workspace, 2, admission.heads, [guest.certificate])
  await sender.dispatch({ type: "beginDeparture", record: signed.record, signer: signed.authority, blobs: [] }, { project: false })
  failOwner = true
  await expect(sender.flushPeer("owner")).rejects.toThrow("Injected receiver storage failure")
  expect((await sender.departure())?.state).toBe("pending")
  expect((await sender.departure())?.record).toEqual(signed.record)
  now += 60_000
  await sender.flushPeer("owner")
  expect((await sender.departure())?.state).toBe("completed")
  expect((await sender.departure())?.record).toEqual(signed.record)
  const receiverRow = await ownerStore.read(), senderRow = await guestStore.read()
  expect(receiverRow).toHaveProperty("metadata")
  expect(senderRow).toHaveProperty("metadata")
  expect((await sender.departure())?.record).toEqual(signed.record)
  expect((await guestStore.read())?.revision).toBe(senderRow?.revision)
  expect((await receiver.invitationMembers()).some(member => member.person === guest.identity.personId)).toBe(false)
  const renewed = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor", 3)
  const renewedPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", grant: renewed,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], userAgent: "test" })
  await receiver.recordInvitation("guest-reapproved", "guest", { workspaceId: workspace, peer: renewedPeer, capabilities: workspacePeerCapabilities })
  expect((await receiver.invitationMembers()).some(member => member.person === guest.identity.personId && member.grant.payload.accessEpoch === 3)).toBe(true)
  database.close()
}, 30_000)

it("Given a purged board, answer only admitted probes with the retained signed departure", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest")
  const workspaceId = crypto.randomUUID()
  const grant = await createWorkspaceGrant(owner, workspaceId, guest.identity.personId, "editor", 2)
  const source = await createPeerAdvertisement(owner, { workspaceId, endpoint: "owner", userAgent: "test" })
  const credential = { workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate] }
  const peer = await createPeerAdvertisement(guest, { ...credential, grant, endpoint: "guest", userAgent: "test" })
  const departure = await createWorkspaceDeparture(guest, workspaceId, 2, ["a".repeat(64)], [guest.certificate])
  const send = vi.fn<MeshStream["send"]>().mockResolvedValue(undefined)
  const stream = { send, async closeSend() {}, async reset() {} } as unknown as MeshStream
  const serve = (remoteEndpointId: string, operation: object, proof = departure, catalog?: unknown) => BrowserWorkspaceRuntime.receiveRoutedPeer(
    { remoteEndpointId } as MeshConnection, () => undefined, { stream, frame: new TextEncoder().encode(JSON.stringify({
      protocol: "meta-mesh-workspace/1", handshake: { workspaceId, peer: source, capabilities: workspacePeerCapabilities }, ...operation,
    })) }, async () => ({ credential: { ...credential, catalog }, peer, departure: proof }))
  await expect(serve("other", { probe: true })).rejects.toThrow()
  await expect(serve("owner", { after: null })).rejects.toThrow()
  await expect(serve("owner", { probe: true }, {
    ...departure, record: { ...departure.record, signature: "invalid" },
  })).rejects.toThrow()
  const revoked = await createWorkspaceDeviceRevocation(owner, workspaceId, owner.identity.personId,
    owner.device.deviceId, ["a".repeat(64)], [owner.certificate])
  await expect(serve("owner", { probe: true }, departure, { deviceRevocations: [revoked] })).rejects.toThrow("Workspace probe access denied")
  expect(send).not.toHaveBeenCalled()
  await serve("owner", { probe: true })
  expect(JSON.parse(new TextDecoder().decode(send.mock.calls[0]![0]))).toEqual({
    handshake: { workspaceId, peer, capabilities: workspacePeerCapabilities },
    notice: { revocations: [], deviceRevocations: [], departures: [{ record: departure.record, signer: departure.authority }] },
  })
})
