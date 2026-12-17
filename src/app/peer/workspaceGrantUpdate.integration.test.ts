import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, workspacePeerCapabilities, workspacePayloadCapability,
  type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { MeshConnection, MeshStream } from "@meta-uber/mesh-transport"
import { canonicalizeJson, bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest, sha256Base64Url } from "../../domain/identity"
import { createWorkspaceGrant } from "../../domain/proofs"
import { initializeAutomerge } from "../../crdt"
import { readLocal, writeLocal } from "../../localDb"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { readWorkspaceEngineCheckpoint } from "../../storageJournal"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { evaluateWorkspace } from "../../vendor/browser-policy/tincanban_browser_policy.js"
import { peerStore } from "./peerStore"
import { workspaceLiveOperations } from "./workspaceLiveOperations"

beforeAll(async () => {
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("retains one promotion through an offline attempt and applies the signed role before the recipient ACK", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const owner = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspace = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Grant update" })
  const ownerRaw = await readLocal("tincanban.local_profile.v1")
  if (!ownerRaw) throw new Error("Owner profile unavailable")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest")
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "visitor", 2)
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner" })
  let guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const capabilities = [...workspacePeerCapabilities, workspacePayloadCapability]
  const ownerHandshake = { workspaceId: workspace, peer: ownerPeer, capabilities }
  const guestHandshake = () => ({ workspaceId: workspace, peer: guestPeer, capabilities })
  await writeLocal("tincanban.local_profile.v1", ownerRaw); clearInMemoryProfileForReloadTest()
  const authority = await peerStore.getWorkspaceAuthority(workspace)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-secret" })
  const initial = await openBrowserWorkspaceEngine({ workspace, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => ownerHandshake, connect: async () => { throw new Error("Unused") } })
  if (!initial) throw new Error("Owner runtime unavailable")
  await initial.recordInvitation("guest-invite", "guest", guestHandshake())
  const saved = await readWorkspaceEngineCheckpoint(workspace)
  if (!saved) throw new Error("Workspace checkpoint unavailable")
  const config = JSON.parse(saved.configuration)
  const ownerAuthority = JSON.parse(evaluateWorkspace(saved.configuration, "null", saved.bytes, '{"type":"inspectAuthority"}', Date.now())).authority
  const { currentOwner, currentEpoch, ...controls } = ownerAuthority
  const hash = (value: unknown) => sha256Base64Url(new TextEncoder().encode(canonicalizeJson(value)))
  const guestConfig = { ...config, localPerson: guest.identity.personId, localDevice: guest.device.deviceId, localAccessEpoch: 2,
    localGrant: { hash: await hash(grant), role: "visitor", epoch: 2 } }
  expect(currentEpoch).toBeGreaterThan(0)
  const snapshot = { ...controls, workspaceId: workspace, expectedCurrentOwner: currentOwner, document: [] }
  const init = JSON.parse(evaluateWorkspace(JSON.stringify(guestConfig), JSON.stringify({ empty: snapshot }), undefined, '{"type":"inspect"}', Date.now()))
  if (init.rejection) throw new Error(init.rejection)
  let ownerRow = { revision: 1, bytes: saved.bytes, configuration: saved.configuration }
  let guestRow = { revision: 1, bytes: init.checkpoint as string, configuration: JSON.stringify(guestConfig) }
  let offline = true, now = Date.now(), applied = 0, guestCommits = 0, injectRace = false, raced = false
  let armAuthorityChange = false, injectAuthorityChange = false
  const errors: string[] = []
  const ownerStore: WorkspaceCheckpointStore = {
    async read() { return ownerRow },
    async compareAndSet(revision, bytes) { if (ownerRow.revision !== revision) return false; ownerRow = { ...ownerRow, revision: revision + 1, bytes }; return true },
  }
  const guestStore: WorkspaceCheckpointStore = { supportsAuthorityCommit: true,
    async read() { return guestRow },
    async compareAndSet(revision, bytes, _projection, _review, _receipt, _ack, metadata) {
      if (guestRow.revision !== revision) return false
      let configuration = guestRow.configuration
      if (metadata?.grantUpdate) {
        const next = metadata.grantUpdate.grant
        const binding = { hash: await hash(next), role: next.payload.role, epoch: next.payload.accessEpoch ?? 1 }
        if (guestRow.bytes === bytes && canonicalizeJson(JSON.parse(configuration).localGrant) === canonicalizeJson(binding)) return true
        configuration = JSON.stringify({ ...JSON.parse(configuration), localAccessEpoch: next.payload.accessEpoch ?? 1, localGrant: binding })
        guestCommits++
      }
      guestRow = { revision: revision + 1, bytes, configuration }; return true
    },
  }
  const blobs = { async readRange() { return undefined }, async putStream() {} }
  const receiver = new BrowserWorkspaceRuntime({ workspace, policy: { evaluateWorkspace }, config: guestConfig, initialSnapshot: null,
    storage: guestStore, blobs, clock: () => now, handshake: guestHandshake, connect: async () => { throw new Error("Unused") },
    async onGrantUpdated({ grant: next }) { applied++; guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace,
      endpoint: "guest", grant: next, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }) },
  })
  const connect = async (): Promise<MeshConnection> => {
    if (offline) throw new Error("Guest offline")
    if (!raced) injectRace = true
    if (armAuthorityChange) { injectAuthorityChange = true; armAuthorityChange = false }
    return { remoteEndpointId: "guest", async close() {}, async acceptStream() { throw new Error("Unused") }, async openStream() {
      const request = Promise.withResolvers<Uint8Array>(), response = Promise.withResolvers<Uint8Array>()
      const stream = (read: Promise<Uint8Array>, send: (bytes: Uint8Array) => void): MeshStream => ({
        async send(bytes) { send(bytes) }, async read() { return read }, async readRaw() { return read }, async closeSend() {}, async reset() {},
      })
      const client = stream(response.promise, request.resolve), server = stream(request.promise, response.resolve)
      void receiver.receivePeer({ remoteEndpointId: "owner", async close() {}, async openStream() { throw new Error("Unused") },
        async acceptStream() { return server } }).catch(response.reject)
      return client
    } }
  }
  const senderPolicy = { evaluateWorkspace(configuration: string, snapshot: string, checkpoint: string | undefined, request: string, timestamp: number) {
    const result = evaluateWorkspace(configuration, snapshot, checkpoint, request, timestamp)
    if (JSON.parse(request).type === "inspectGrantUpdates") {
      if (injectRace) { injectRace = false; raced = true; ownerRow = { ...ownerRow, revision: ownerRow.revision + 1 } }
      if (injectAuthorityChange) {
        injectAuthorityChange = false
        ownerRow = { ...ownerRow, revision: ownerRow.revision + 1,
          configuration: JSON.stringify({ ...JSON.parse(ownerRow.configuration), localAccessEpoch: 999 }) }
      }
    }
    return result
  } }
  const sender = new BrowserWorkspaceRuntime({ workspace, policy: senderPolicy, config, initialSnapshot: null,
    storage: ownerStore, blobs, clock: () => now, handshake: () => ownerHandshake, connect,
    onError: error => { errors.push(error instanceof Error ? error.message : String(error)) } })
  await sender.dispatch({ type: "peerRoute", endpoint: "guest", handshake: guestHandshake() }, { project: false })
  const actions = workspaceLiveOperations(new Map([[workspace, sender]]) as never, () => {}, owner)
  expect(await actions.promotePerson(workspace, guest.identity.personId)).toEqual({ pending: true })
  const [issued] = await sender.grantUpdates(guest.identity.personId)
  expect(issued?.grant.payload.role).toBe("editor")
  expect((await sender.grantUpdateDelivery(issued!.updateId, guest.device.deviceId)).confirmed).toBe(false)
  offline = false; now += 60_000
  expect(await actions.promotePerson(workspace, guest.identity.personId)).toEqual({ pending: expect.any(Boolean) })
  try {
    await vi.waitFor(async () => expect((await sender.grantUpdateDelivery(issued!.updateId, guest.device.deviceId)).confirmed).toBe(true), { timeout: 10_000 })
  } catch { throw new Error(`Grant delivery did not confirm: ${errors.join("; ")}`) }
  expect(await actions.promotePerson(workspace, guest.identity.personId)).toEqual({ pending: false })
  expect((await sender.grantUpdates(guest.identity.personId))).toHaveLength(1)
  expect(guestPeer.grant?.payload.role).toBe("editor")
  expect(applied).toBeGreaterThanOrEqual(1)
  expect(guestCommits).toBe(1)
  expect(raced).toBe(true)
  const originalConfiguration = ownerRow.configuration
  armAuthorityChange = true
  expect(await actions.renewPersonAccess(workspace, guest.identity.personId)).toEqual({ pending: true })
  expect(errors).toContain("Workspace authority changed during grant delivery")
  expect(guestCommits).toBe(1)
  ownerRow = { ...ownerRow, configuration: originalConfiguration }
  const renewal = (await sender.grantUpdates(guest.identity.personId)).at(-1)!
  expect((await sender.grantUpdateDelivery(renewal.updateId, guest.device.deviceId)).confirmed).toBe(false)
}, 30_000)
