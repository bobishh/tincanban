import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, type createWorkspaceOwnershipTransfer, workspacePeerCapabilities,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest, signEnvelope } from "../../domain/identity"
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

it("Given ownership transfers, when the new owner writes, the former owner receives the change", async () => {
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
  store.put({ revision: 1, bytes: checkpoint.bytes, configuration: checkpoint.configuration }, "owner")
  store.put({ revision: 1, bytes: checkpoint.bytes, configuration: JSON.stringify({ ...config, localPerson: guest.identity.personId,
    localDevice: guest.device.deviceId, localAccessEpoch: 2 }) }, "guest")
  await new Promise<void>((resolve, reject) => { transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error) })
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
  const ownerStore = makeStore("owner"), guestStore = makeStore("guest")
  const blobs = { async readRange() { return undefined }, async putStream() {} }
  const policy = { evaluateWorkspace }
  const current = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", userAgent: "test" })
  const connect = (source: "owner" | "guest") => async (): Promise<MeshConnection> => {
    const target = source === "owner" ? "guest" : "owner"
    return { remoteEndpointId: target, async close() {}, async acceptStream() { throw new Error("Unused") }, async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
      const receiver = target === "owner" ? ownerRuntime : guestRuntime
      void receiver.receivePeer({ remoteEndpointId: source, async close() {}, async openStream() { throw new Error("Unused") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    } }
  }
  const adopt = async (runtime: BrowserWorkspaceRuntime<unknown>, transfer: Awaited<ReturnType<typeof createWorkspaceOwnershipTransfer>>) => {
    const current = await runtime.currentAuthority()
    const { currentOwner, currentEpoch, ...evidence } = current
    expect(currentOwner.personId).toBe(transfer.payload.fromOwnerPersonId)
    expect(currentEpoch).toBeLessThan(transfer.payload.epoch)
    await runtime.dispatch({ type: "authority", snapshot: { ...evidence, workspaceId: workspace,
      expectedCurrentOwner: { personId: transfer.payload.toOwnerPersonId, publicKey: transfer.payload.toOwnerPublicKey,
        certificates: transfer.payload.toOwnerCertificates }, ownershipTransfers: [...evidence.ownershipTransfers, transfer], document: [] } }, { project: false })
  }
  const guestRuntime: BrowserWorkspaceRuntime<unknown> = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: guestStore, blobs,
    handshake: () => guestHandshake, connect: connect("guest"), onPeerOwnership: async (_source, proposal, ensureCurrent) => {
      await ensureCurrent()
      await adopt(guestRuntime, proposal.transfer)
      guestRuntime.updateLocalPeer(current)
    } })
  const ownerRuntime: BrowserWorkspaceRuntime<unknown> = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: ownerStore, blobs,
    handshake: () => ownerHandshake, connect: connect("owner") })
  await ownerRuntime.dispatch({ type: "peerRoute", endpoint: "guest", handshake: guestHandshake }, { project: false })
  await guestRuntime.dispatch({ type: "forgetPeerRoutes", device: guest.device.deviceId }, { project: false })
  await guestRuntime.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })
  const { createOwnershipProposal } = await import("./workspaceOwnershipScope")
  const credential = await peerStore.getWorkspaceCredential(workspace)
  if (!credential) throw new Error("Workspace credential unavailable")
  const proposal = await createOwnershipProposal(owner, workspace, { payload: { personId: guest.identity.personId },
    publicKey: guest.identity.publicKey, certificates: [guest.certificate] }, credential, peerStore, admission.heads)
  const { transfer } = proposal
  await ownerRuntime.recordOwnershipProposal(proposal)
  const received = await ownerRuntime.deliverOwnership("guest", proposal)
  expect((await guestRuntime.currentAuthority()).currentOwner.personId).toBe(guest.identity.personId)
  await adopt(ownerRuntime, transfer)
  expect((await ownerRuntime.currentAuthority()).currentOwner.personId).toBe(guest.identity.personId)
  const former = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", grant: transfer.payload.formerOwnerGrant,
    ownerPublicKey: guest.identity.publicKey, ownerCertificates: [guest.certificate], userAgent: "test" })
  ownerRuntime.updateLocalPeer(former)
  await ownerRuntime.dispatch({ type: "peerRoute", endpoint: "guest", handshake: received.handshake }, { project: false })
  await expect(guestRuntime.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })).rejects.toThrow()
  await ownerRuntime.pullPeer("guest")
  expect(await guestRuntime.peerEndpoints()).toContain("owner")
  await guestRuntime.submit({ kind: "renameWorkspace", title: "New owner change" }, {
    personId: guest.identity.personId, deviceId: guest.device.deviceId, publicKey: guest.identity.publicKey,
    certificates: [guest.certificate], sign: payload => signEnvelope(guest.privateKeys.devicePrivateKey, payload, guest.device.deviceId),
  })
  await guestRuntime.flushPeer("owner")
  expect(JSON.stringify(await ownerRuntime.projection())).toContain("New owner change")
  await ownerRuntime.submit({ kind: "renameWorkspace", title: "Former owner editor change" }, {
    personId: owner.identity.personId, deviceId: owner.device.deviceId, publicKey: owner.identity.publicKey,
    certificates: [owner.certificate], sign: payload => signEnvelope(owner.privateKeys.devicePrivateKey, payload, owner.device.deviceId),
  }, transfer.payload.formerOwnerGrant)
  await ownerRuntime.flushPeer("guest")
  expect(JSON.stringify(await guestRuntime.projection())).toContain("Former owner editor change")
  await expect(ownerRuntime.recordOwnershipProposal(proposal)).rejects.toThrow()
  database.close()
}, 30_000)
