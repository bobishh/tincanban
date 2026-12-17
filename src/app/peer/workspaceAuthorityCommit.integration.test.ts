import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, createWorkspaceDeparture, workspacePeerCapabilities,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant } from "../../domain/proofs"
import { readLocal, writeLocal } from "../../localDb"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceEngineCheckpoint, readWorkspaceRevisionRecord } from "../../storageJournal"
import { persistRuntimeCheckpoint } from "../../runtime/workspaceCommit"
import { peerStore } from "./peerStore"
import { evaluateWorkspace } from "../../vendor/browser-policy/tincanban_browser_policy.js"

beforeAll(async () => {
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given a signed departure, when the app commits the SDK authority transition, then it does not verify the same records twice", async () => {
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
  const makeStore = (key: string): WorkspaceCheckpointStore => ({ supportsAuthorityCommit: true,
    read: () => new Promise((resolve, reject) => { const request = database.transaction("checkpoints").objectStore("checkpoints").get(key)
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) }),
    compareAndSet: (revision, bytes, _projection, _review, _receipt, _ack, metadata) => new Promise((resolve, reject) => {
      const tx = database.transaction("checkpoints", "readwrite"), objects = tx.objectStore("checkpoints"), read = objects.get(key)
      let matched = false
      read.onsuccess = () => { const row = read.result; matched = row.revision === revision
        if (matched) objects.put({ ...row, revision: row.revision + 1, bytes, ...(metadata ? { metadata } : {}) }, key) }
      tx.oncomplete = () => resolve(matched); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error)
    }) })
  const guestStore = makeStore("guest")
  const policy = { evaluateWorkspace }
  const blobStore = { async readRange() { return undefined }, async putStream() {} }
  const receiver = initial
  const duplicate = vi.spyOn(meshRustRuntime().state, "planAuthorityMerge")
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
  await expect(sender.dispatch({ type: "beginDeparture", record: { ...signed.record, signature: "invalid" }, signer: signed.authority, blobs: [] }, { project: false })).rejects.toThrow()
  await sender.dispatch({ type: "beginDeparture", record: signed.record, signer: signed.authority, blobs: [] }, { project: false })
  await sender.flushPeer("owner")
  const duplicateCalls = duplicate.mock.calls.length
  duplicate.mockRestore()
  expect(duplicateCalls).toBe(0)
  const committed = await readWorkspaceRevisionRecord(workspace)
  expect(committed?.revision).not.toBe(admission.revision)
  const stale = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspace, admission.revision,
    { kind: "advance", bytes: checkpoint.bytes, checkWrite() {} }, () => {})
  expect(stale.matched).toBe(false)
  expect((await readWorkspaceRevisionRecord(workspace))?.revision).toBe(committed?.revision)
  expect((await sender.departure())?.state).toBe("completed")
  expect((await sender.departure())?.record).toEqual(signed.record)
  const senderRow = await guestStore.read()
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
