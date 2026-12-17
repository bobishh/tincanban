import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, createWorkspaceSuccessionClaim, createWorkspaceSuccessionVote, workspacePeerCapabilities, workspacePayloadCapability,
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

it("Given a signed succession policy and vote, when peers exchange them, both checkpoints retain one copy", async () => {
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
  const ownerHandshake = { workspaceId: workspace, peer: ownerPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] }
  const guestHandshake = { workspaceId: workspace, peer: guestPeer, capabilities: [...workspacePeerCapabilities, workspacePayloadCapability] }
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
  const retained: { scope?: unknown } = {}
  let droppedAck = ""
  const makeStore = (key: string): WorkspaceCheckpointStore => ({ supportsAuthorityCommit: true,
    read: () => new Promise((resolve, reject) => { const request = database.transaction("checkpoints").objectStore("checkpoints").get(key)
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) }),
    compareAndSet: (revision, bytes, _projection, _review, _receipt, _ack, metadata) => new Promise((resolve, reject) => {
      const tx = database.transaction("checkpoints", "readwrite"), objects = tx.objectStore("checkpoints"), read = objects.get(key)
      let matched = false
      read.onsuccess = () => { const row = read.result; matched = row.revision === revision
        if (matched && row.bytes !== bytes) objects.put({ ...row, revision: row.revision + 1, bytes, ...(metadata ? { metadata } : {}),
          ...(key === "owner" && metadata && retained.scope ? { configuration: JSON.stringify({ ...JSON.parse(row.configuration), archiveAuthority: retained.scope }) } : {}) }, key) }
      tx.oncomplete = () => resolve(matched); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error)
    }) })
  const ownerStore = makeStore("owner"), guestStore = makeStore("guest")
  const blobs = { async readRange() { return undefined }, async putStream() {} }
  const policy = { evaluateWorkspace }
  const connect = (source: "owner" | "guest") => async (): Promise<MeshConnection> => {
    const target = source === "owner" ? "guest" : "owner"
    return { remoteEndpointId: target, async close() {}, async acceptStream() { throw new Error("Unused") }, async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      const client = stream(response.promise, request.resolve), server = stream(request.promise, bytes => {
        if (droppedAck && JSON.parse(new TextDecoder().decode(bytes)).ack === droppedAck) {
          droppedAck = ""; response.reject(new Error("Lost succession ACK")); return
        }
        response.resolve(bytes)
      })
      const receiver = target === "owner" ? ownerRuntime : guestRuntime
      void receiver.receivePeer({ remoteEndpointId: source, async close() {}, async openStream() { throw new Error("Unused") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    } }
  }
  const contact = vi.fn()
  const ownerRuntime: BrowserWorkspaceRuntime<unknown> = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: ownerStore, blobs,
    handshake: () => ownerHandshake, connect: connect("owner"), onPeerContact: contact, onPeerSuccession: async (_source, incoming, ensureCurrent) => {
      await ensureCurrent()
      const current = await ownerRuntime.currentAuthority()
      if (current.currentOwner.personId === incoming.claim.payload.toOwnerPersonId) return
      const { currentOwner, currentEpoch, ...prior } = current
      expect(currentOwner.personId).toBe(incoming.claim.payload.fromOwnerPersonId)
      expect(currentEpoch).toBeLessThan(incoming.claim.payload.epoch)
      await ownerRuntime.dispatch({ type: "authority", snapshot: { ...prior, workspaceId: workspace,
        expectedCurrentOwner: { personId: guest.identity.personId, publicKey: guest.identity.publicKey, certificates: [guest.certificate] },
        successionClaims: [...prior.successionClaims, incoming.claim], document: [] } }, { project: false })
      const refreshed = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", grant: incoming.claim.payload.formerOwnerGrant,
        ownerPublicKey: guest.identity.publicKey, ownerCertificates: [guest.certificate], userAgent: "test" })
      ownerRuntime.updateLocalPeer(refreshed)
    } })
  const guestRuntime: BrowserWorkspaceRuntime<unknown> = new BrowserWorkspaceRuntime({ workspace, policy, config, initialSnapshot: null, storage: guestStore, blobs,
    handshake: () => guestHandshake, connect: connect("guest") })
  await ownerRuntime.dispatch({ type: "peerRoute", endpoint: "guest", handshake: guestHandshake }, { project: false })
  await guestRuntime.dispatch({ type: "peerRoute", endpoint: "owner", handshake: ownerHandshake }, { project: false })
  await guestRuntime.probePeer("owner")
  expect(contact).toHaveBeenCalledWith(expect.objectContaining({ member: guestPeer }))
  const { workspaceSuccessionActions } = await import("./workspaceSuccessionActions")
  const inspectAuthority = vi.spyOn(BrowserWorkspaceRuntime.prototype, "currentAuthority")
  await workspaceSuccessionActions(new Map([[workspace, ownerRuntime]]) as never, owner, () => {}).setSuccessor(workspace, guest.identity.personId)
  expect(inspectAuthority).toHaveBeenCalledOnce()
  inspectAuthority.mockRestore()
  const succession = (await ownerRuntime.succession()).policy
  if (!succession) throw new Error("Workspace succession policy unavailable")
  const forged = structuredClone(succession); forged.signature = "forged"
  await expect(ownerRuntime.sendPeerPayload("guest", { type: "workspace-succession", policy: forged, votes: [] })).rejects.toThrow()
  await guestRuntime.pullPeerPayload("owner")
  expect((await guestRuntime.succession()).policy).toEqual(succession)
  const vote = await createWorkspaceSuccessionVote(guest, succession, guest.identity.personId, grant)
  await guestRuntime.recordSuccessionVote(vote)
  await guestRuntime.sendPeerPayload("owner", { type: "workspace-succession", policy: succession, votes: [vote] })
  expect((await ownerRuntime.succession()).votes).toEqual([vote])
  const revision = (await ownerStore.read())?.revision
  await guestRuntime.sendPeerPayload("owner", { type: "workspace-succession", policy: succession, votes: [vote] })
  expect((await ownerStore.read())?.revision).toBe(revision)
  const claim = await createWorkspaceSuccessionClaim(guest, succession, [vote], grant, admission.heads, 2)
  const scope = authority.scopeAuthoritySnapshot
  if (!scope) throw new Error("Workspace scope authority unavailable")
  const { meshRustRuntime } = await import("@meta-uber/mesh-replication/runtime")
  const currentScope = meshRustRuntime().state.validateScopeAuthority(scope, Date.now()) as { controlEpoch: number }
  const transfers = "successionTransfers" in scope && Array.isArray(scope.successionTransfers) ? scope.successionTransfers : []
  const nextScope = { ...scope, successionTransfers: [...transfers,
    { fromControlEpoch: currentScope.controlEpoch, claim, revocations: [] }] }
  retained.scope = nextScope
  const proposal = { claim, scopeAuthoritySnapshot: nextScope, preTransitionHandshake: guestHandshake }
  await guestRuntime.recordSuccessionClaim(proposal)
  const evidence = await guestRuntime.currentAuthority()
  const { currentOwner: previousOwner, currentEpoch: previousEpoch, ...prior } = evidence
  expect(previousOwner.personId).toBe(claim.payload.fromOwnerPersonId)
  expect(previousEpoch).toBeLessThan(claim.payload.epoch)
  await guestRuntime.dispatch({ type: "authority", snapshot: { ...prior, workspaceId: workspace,
    expectedCurrentOwner: { personId: guest.identity.personId, publicKey: guest.identity.publicKey, certificates: [guest.certificate] },
    successionClaims: [...prior.successionClaims, claim], document: [] } }, { project: false })
  expect(await guestRuntime.successionProposal()).toMatchObject(proposal)
  const committedRevision = (await guestStore.read())?.revision
  expect(await guestRuntime.successionProposal()).toMatchObject(proposal)
  expect((await guestStore.read())?.revision).toBe(committedRevision)
  guestRuntime.updateLocalPeer(await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", userAgent: "test" }))
  const retry = guestRuntime
  expect(await retry.successionDeliveryCandidates()).toContain("owner")
  droppedAck = claim.signature
  await expect(retry.deliverPendingSuccession("owner")).rejects.toThrow("Lost succession ACK")
  expect((await ownerRuntime.currentAuthority()).currentOwner.personId).toBe(guest.identity.personId)
  const ownerRevision = (await ownerStore.read())?.revision
  await retry.deliverPendingSuccession("owner")
  expect((await ownerRuntime.currentAuthority()).currentOwner.personId).toBe(guest.identity.personId)
  expect((await ownerStore.read())?.revision).toBe(ownerRevision)
  expect(await guestRuntime.successionProposal()).toBeNull()
  database.close()
}, 30_000)
