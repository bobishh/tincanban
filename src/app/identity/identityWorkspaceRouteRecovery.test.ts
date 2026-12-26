import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest, signEnvelope } from "../../domain/identity"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { createPersonalRoot, registerWorkspaceInRoot } from "../../domain/personalRoot"
import { certHashDefault, createWorkspaceGrant } from "../../domain/proofs"
import { compareAndSwapLocal, deleteLocal, listLocalKeys } from "../../localDb"
import { peerStore } from "../peer/peerStore"
import { applyIdentityDeviceTransfer, createIdentityDeviceTransfer, readIdentityDeviceTransfer } from "./identityDeviceTransfer"
import { confirmIdentityAuthorityFixture } from "./identityAuthority.testSupport"
import { identityWorkspaceRouteRecoveryComponent, readIdentityWorkspaceRouteRecovery,
  restoreIdentityWorkspaceRoutes, planIdentityWorkspaceRouteRecoveryImport, readIdentityWorkspaceRouteRecoveryComponent } from "./identityWorkspaceRouteRecovery"
import { createPeerAdvertisement, createWorkspaceDeviceRevocation } from "../peer/meshRecords"
import { prepareWorkspaceInvitationHost } from "../peer/workspaceInvitationHost"
import { createOwnerReconnectPort } from "../peer/ownerReconnectPort"
import { encodeIdentityDeviceState, decodeIdentityDeviceState, type IdentityDeviceComponent } from "./identityDeviceStateCodec"
import type { SyncNode } from "../peer/transport"

beforeEach(async () => {
  resetIdentityStorageForTest()
  await peerStore.clear()
  vi.stubGlobal("navigator", { ...navigator, userAgent: "test", locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    typeof options === "function" ? (options as () => Promise<unknown>)() : callback?.() } })
  for (const key of await listLocalKeys()) if (key.startsWith("tincanban.identity-workspace-routes.v1.")) await deleteLocal(key)
})
afterEach(() => vi.unstubAllGlobals())

it("Given a missing board copy and conflicting transport keys, when recovering its signed authority, then unblock stored-copy recovery without replacing the connection", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "authority-independent-of-transport"
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId)
  const snapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const credential = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "local-connection",
    epoch: 1, updatedAt: new Date().toISOString() }
  await peerStore.putWorkspaceCredential(credential)
  const mesh = recoveryPort(owner)
  await expect(restoreIdentityWorkspaceRoutes({ mesh, envelopes: [{ ...credential,
    transportSecret: "saved-connection", peers: [], scopeAuthoritySnapshot: snapshot }], workspaceIds: [workspaceId],
    profile: owner, readCredential: id => peerStore.getWorkspaceCredential(id) })).rejects.toThrow(/different|conflict/i)
  expect(await peerStore.getWorkspaceCredential(workspaceId)).toEqual(credential)
})

it.each(["old", "revoked"])("Given a saved connection whose contact is %s, when an owner enrolls a device, then reuse the key and advertise only the current host", async kind => {
  const member = await bootstrapIdentity("Editor")
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = crypto.randomUUID()
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId)
  const scopeAuthoritySnapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor", 1)
  const contact = await createPeerAdvertisement(member, workspaceId, "previous-endpoint", {
    certificates: [member.certificate], grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
    issuedAt: new Date(Date.now() - (kind === "old" ? 31 : 1) * 86_400_000).toISOString() })
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], epoch: 1, transportSecret: "original-key", scopeAuthoritySnapshot, peers: [contact] }
  const personId = owner.identity.personId
  const component = await identityWorkspaceRouteRecoveryComponent({ personId, envelopes: [envelope] })
  await compareAndSwapLocal(await planIdentityWorkspaceRouteRecoveryImport({ personId, components: { workspaceRouteRecovery: component } }))
  const deviceRevocations = kind === "revoked" ? [await createWorkspaceDeviceRevocation(owner, workspaceId, member.identity.personId,
    member.device.deviceId, ["a".repeat(64)], [owner.certificate])] : []
  await peerStore.putWorkspaceAuthority({ version: 1, workspaceId, genesisOwnerPersonId: personId, ownerPersonId: personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], scopeAuthoritySnapshot,
    epoch: 1, updatedAt: new Date().toISOString(), catalog: { deviceRevocations } })
  const saved = await readIdentityWorkspaceRouteRecovery(personId)
  expect(saved.envelopes[0]?.peers).toEqual([contact])
  const fence = await import("../peer/workspacePeerAuthorityFence")
  const guard = vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue()
  try {
    const { envelopes } = await prepareWorkspaceInvitationHost([workspaceId], { endpointId: "new-endpoint" }, owner, () => {})
    expect(envelopes[0]?.transportSecret).toBe("original-key")
    expect(envelopes[0]?.peers.map(peer => peer.advertisement.payload.endpoint)).toEqual(["new-endpoint"])
    expect(envelopes[0]?.deviceRevocations ?? []).toEqual(deviceRevocations)
    expect(await readIdentityWorkspaceRouteRecovery(personId)).toEqual(saved)
  } finally { guard.mockRestore() }
})

it("Given a revoked local device, when restoring a saved connection, then report the SDK denial and leave the key uninstalled", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = crypto.randomUUID()
  const personId = owner.identity.personId
  const revocation = await createWorkspaceDeviceRevocation(owner, workspaceId, personId, owner.device.deviceId, ["a".repeat(64)], [owner.certificate])
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], epoch: 1, transportSecret: "saved-key", peers: [], deviceRevocations: [revocation] }
  await expect(restoreIdentityWorkspaceRoutes({ mesh: recoveryPort(owner), envelopes: [envelope], workspaceIds: [workspaceId],
    profile: owner, readCredential: id => peerStore.getWorkspaceCredential(id) })).rejects.toThrow("Workspace access revoked")
  expect(await peerStore.getWorkspaceCredential(workspaceId)).toBeNull()
})

it("requires owner confirmation before replacing conflicting saved keys when inviting a new peer", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "conflicting-invitation-keys"
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], epoch: 1, peers: [] }
  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId,
    envelopes: ["first", "second"].map(transportSecret => ({ ...envelope, transportSecret })) })
  await compareAndSwapLocal(await planIdentityWorkspaceRouteRecoveryImport({ personId: owner.identity.personId,
    components: { workspaceRouteRecovery: component } }))
  const fence = await import("../peer/workspacePeerAuthorityFence")
  const guard = vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue()
  const authority = vi.spyOn(peerStore, "getWorkspaceAuthority").mockResolvedValue({ ...envelope, scopeAuthoritySnapshot: {} } as never)
  const publish = vi.spyOn(peerStore, "putWorkspaceCredentialProjection").mockResolvedValue(undefined)
  const node = { endpointId: "owner-endpoint" } as SyncNode
  try {
    await expect(prepareWorkspaceInvitationHost([workspaceId], node, owner, () => {})).rejects.toMatchObject({ name: "WorkspaceConnectionConflict", workspaceId })
    expect(publish).not.toHaveBeenCalled()
  } finally { guard.mockRestore(); authority.mockRestore(); publish.mockRestore() }
})

function recoveryPort(profile: Awaited<ReturnType<typeof bootstrapIdentity>>) {
  return createOwnerReconnectPort({ getProfile: async () => profile,
    ensureNode: async () => ({ endpointId: "recovery-endpoint" }) as SyncNode, assertActive: () => {} })
}

async function decodedRoutes(component: IdentityDeviceComponent) {
  return readIdentityWorkspaceRouteRecoveryComponent({ personId: component.value.personId as string,
    components: { workspaceRouteRecovery: component } })
}

it("Given individually bounded catalogs whose merged signed evidence exceeds the old JSON budget, when importing and exporting repeatedly, then retain every connection within the compressed profile budget", { timeout: 15_000 }, async () => {
  const owner = await bootstrapIdentity("Owner")
  const personId = owner.identity.personId
  const envelopes = Array.from({ length: 100 }, (_, index) => ({ version: 1 as const,
    workspaceId: `board-${index}`, ownerPersonId: personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: Array.from({ length: 32 }, () => owner.certificate),
    transportSecret: `original-secret-${index}`, epoch: 1, peers: [], revocations: [] }))
  const importCatalog = async (part: typeof envelopes) => {
    const component = await identityWorkspaceRouteRecoveryComponent({ personId, envelopes: part })
    await compareAndSwapLocal(await planIdentityWorkspaceRouteRecoveryImport({ personId,
      components: { workspaceRouteRecovery: component } }))
  }
  expect(new TextEncoder().encode(JSON.stringify({ personId, envelopes })).byteLength).toBeGreaterThan(900 * 1024)
  await importCatalog(envelopes.slice(0, 50))
  await importCatalog(envelopes.slice(50))
  const expected = [...envelopes].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
  expect((await readIdentityWorkspaceRouteRecovery(personId)).envelopes).toEqual(expected)
  const component = await identityWorkspaceRouteRecoveryComponent({ personId, envelopes })
  expect(new TextEncoder().encode(JSON.stringify(component)).byteLength).toBeLessThan(900 * 1024)
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  for (const envelope of envelopes) registerWorkspaceInRoot(root, envelope.workspaceId, envelope.workspaceId, "grant-hash")
  await confirmIdentityAuthorityFixture(root, [owner.certificate])
  const manifest = await createIdentityDeviceTransfer(root, [owner.certificate])
  const wire = encodeIdentityDeviceState(manifest)
  expect(wire.byteLength).toBeLessThan(1024 * 1024)
  expect((await readIdentityWorkspaceRouteRecoveryComponent(decodeIdentityDeviceState(wire, personId))).envelopes).toEqual(expected)
  for (let pass = 0; pass < 2; pass++) {
    await compareAndSwapLocal(await planIdentityWorkspaceRouteRecoveryImport({ personId,
      components: { workspaceRouteRecovery: component } }))
    expect((await decodedRoutes(component)).envelopes).toEqual(expected)
    expect((await readIdentityWorkspaceRouteRecovery(personId)).envelopes).toEqual(expected)
  }
  const oversized = { ...component, value: { ...component.value, uncompressedBytes: 8 * 1024 * 1024 + 1 } }
  await expect(planIdentityWorkspaceRouteRecoveryImport({ personId,
    components: { workspaceRouteRecovery: oversized } })).rejects.toThrow(/Invalid packed/)
  expect((await readIdentityWorkspaceRouteRecovery(personId)).envelopes).toEqual(expected)
})

it("Given the same signed contacts, when the catalog is rebuilt, then reuse verification and validate only a changed contact", async () => {
  const owner = await bootstrapIdentity("Owner")
  const personId = owner.identity.personId
  const workspaceId = "reuse-signed-contacts"
  const ownerCertificates = [owner.certificate]
  const createRoute = (instanceId: string, routeSequence = 1) => createPeerAdvertisement(owner, workspaceId, instanceId,
    { certificates: ownerCertificates, ownerPublicKey: owner.identity.publicKey, ownerCertificates, instanceId, routeSequence })
  const first = await createRoute("first")
  const second = await createRoute("second")
  const raw = { personId, envelopes: [{ version: 1 as const, workspaceId, ownerPersonId: personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates, transportSecret: "local-connection",
    epoch: 1, peers: [first, second], revocations: [] }] }
  const verify = vi.spyOn(meshRustRuntime().state, "verifyWorkspaceMemberBundle")
  try {
    const initial = await identityWorkspaceRouteRecoveryComponent(raw)
    expect(verify).toHaveBeenCalledTimes(2)
    expect(await identityWorkspaceRouteRecoveryComponent(structuredClone(raw))).toEqual(initial)
    expect(verify).toHaveBeenCalledTimes(2)
    raw.envelopes[0]!.peers[1] = await createRoute("second", 2)
    expect(await identityWorkspaceRouteRecoveryComponent(raw)).not.toEqual(initial)
    expect(verify).toHaveBeenCalledTimes(3)
    raw.envelopes[0]!.ownerCertificates = []
    await identityWorkspaceRouteRecoveryComponent(raw)
    expect(verify).toHaveBeenCalledTimes(5)
  } finally { verify.mockRestore() }
})

it("Given an unchanged route catalog, when leases expire or the clock moves backward, then refresh contact selection safely", async () => {
  const owner = await bootstrapIdentity("Owner")
  const personId = owner.identity.personId
  const workspaceId = "route-cache-clock"
  const now = Date.now()
  const expiresAt = now + 30_000
  const ownerCertificates = [owner.certificate]
  const peers = await Promise.all(["1", "2", "3"].map(instanceId => createPeerAdvertisement(owner, workspaceId, instanceId, {
    certificates: ownerCertificates, ownerPublicKey: owner.identity.publicKey, ownerCertificates, instanceId,
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
  })))
  const input = { personId, envelopes: [{ version: 1 as const, workspaceId, ownerPersonId: personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates, epoch: 1, peers, revocations: [],
    transportSecret: "test-clock" }] }
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const verify = vi.spyOn(meshRustRuntime().state, "verifyWorkspaceMemberBundle")
  const readPeers = async () => (await decodedRoutes(await identityWorkspaceRouteRecoveryComponent(input))).envelopes[0]!.peers
  try {
    expect(await readPeers()).toHaveLength(3)
    expect(verify).toHaveBeenCalledTimes(3)
    clock.mockReturnValue(expiresAt)
    expect(await readPeers()).toHaveLength(2)
    expect(verify).toHaveBeenCalledTimes(3)
    clock.mockReturnValue(now - 6 * 60_000)
    expect(await readPeers()).toHaveLength(0)
    expect(verify).toHaveBeenCalledTimes(6)
    clock.mockReturnValue(now)
    expect(await readPeers()).toHaveLength(3)
    expect(verify).toHaveBeenCalledTimes(9)
  } finally {
    clock.mockRestore()
    verify.mockRestore()
  }
})

it("Given many expired browser instances for one device, when exporting recovery contacts, then keep recent fallback contacts without growing the identity catalog forever", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "bounded-recovery-contacts"
  const peers = await Promise.all(Array.from({ length: 8 }, (_, index) => createPeerAdvertisement(owner,
    workspaceId, `endpoint-${index}`, { certificates: [owner.certificate], ownerPublicKey: owner.identity.publicKey,
      ownerCertificates: [owner.certificate], instanceId: `instance-${index}`, routeSequence: 1,
      issuedAt: new Date(Date.now() - (10 - index) * 60_000).toISOString(),
      expiresAt: new Date(Date.now() - (9 - index) * 60_000).toISOString() })))
  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: [{
    version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "retained-secret", epoch: 1, peers,
  }] })
  const restored = (await decodedRoutes(component)).envelopes[0]!
  expect(restored.transportSecret).toBe("retained-secret")
  expect(restored.peers.map(peer => peer.advertisement.payload.endpoint).sort()).toEqual(["endpoint-6", "endpoint-7"])
})

it("Given an older uncompressed component, when reading after upgrade, then retain its original connection", async () => {
  const owner = await bootstrapIdentity("Owner")
  const envelope = { version: 1, workspaceId: "legacy-route", ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "original", epoch: 1, peers: [] }
  expect((await decodedRoutes({ schema: "workspace-route-recovery@1", required: false,
    value: { personId: owner.identity.personId, envelopes: [envelope] } })).envelopes).toEqual([envelope])
})

it("Given forbidden private key material inside a packed optional component, when importing, then reject before creating a storage plan", async () => {
  const { packWorkspaceRoutes } = await import("./identityWorkspaceRoutePacking")
  const component = { schema: "workspace-route-recovery@2", required: false,
    value: packWorkspaceRoutes({ personId: "owner", envelopes: [], privateKeys: { key: "forbidden" } }, 900 * 1024) }
  await expect(decodedRoutes(component)).rejects.toThrow(/private keys/)
})

it("Given a nearly full portable profile and repeated owner proofs across boards, when exporting routes, then fit the existing manifest budget and restore every original connection", async () => {
  const owner = await bootstrapIdentity("Owner")
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  await confirmIdentityAuthorityFixture(root, [owner.certificate])
  const manifest = await createIdentityDeviceTransfer(root, [owner.certificate])
  manifest.components.retained = { schema: "retained-profile@1", required: false,
    value: { personId: owner.identity.personId, text: "p".repeat(930 * 1024) } }
  expect(encodeIdentityDeviceState(manifest).byteLength).toBeLessThan(1024 * 1024)
  const envelopes = Array.from({ length: 200 }, (_, index) => ({ version: 1 as const,
    workspaceId: `retained-board-${index}`, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
    transportSecret: `original-secret-${index}`, epoch: 1, peers: [], revocations: [] }))
  manifest.components.workspaceRouteRecovery = await identityWorkspaceRouteRecoveryComponent({
    personId: owner.identity.personId, envelopes })
  const wire = encodeIdentityDeviceState(manifest)
  const recovered = await readIdentityWorkspaceRouteRecoveryComponent(decodeIdentityDeviceState(wire, owner.identity.personId))
  expect(recovered.envelopes).toEqual([...envelopes].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)))
  expect(wire.byteLength).toBeLessThan(1024 * 1024)
})

it("Given an owner catalog already carries the original connection, when automatic sync first activates the recovered board, then reuse its secret instead of creating another mesh", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "owner-recovery-before-activation"
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  registerWorkspaceInRoot(root, workspaceId, workspaceId, "grant-hash")
  await confirmIdentityAuthorityFixture(root, [owner.certificate])
  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: [{
    version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "original-shared-secret", epoch: 1, peers: [], revocations: [],
  }] })
  await compareAndSwapLocal(await planIdentityWorkspaceRouteRecoveryImport({ personId: owner.identity.personId,
    components: { workspaceRouteRecovery: component } }))
  const mesh = recoveryPort(owner)
  const recovered = await readIdentityWorkspaceRouteRecovery(owner.identity.personId)
  await restoreIdentityWorkspaceRoutes({ mesh, envelopes: recovered.envelopes, workspaceIds: [workspaceId], profile: owner,
    readCredential: id => peerStore.getWorkspaceCredential(id) })
  expect(await peerStore.getWorkspaceCredential(workspaceId)).toMatchObject({ transportSecret: "original-shared-secret" })
})

it("Given a workspace credential and signed member route, when capturing private identity state, then carry the original secret, current epoch, and route bundle", async () => {
  const profile = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const ray = await bootstrapIdentity("Ray")
  const workspaceId = "recovered-workspace"
  const root = createPersonalRoot(profile, await certHashDefault(profile.certificate))
  registerWorkspaceInRoot(root, workspaceId, workspaceId, "grant-hash")
  await confirmIdentityAuthorityFixture(root, [profile.certificate])
  const now = new Date().toISOString()
  const grant = await createWorkspaceGrant(profile, workspaceId, ray.identity.personId, "editor", 2)
  const bundle = await createPeerAdvertisement(ray, workspaceId, "ray-endpoint", { certificates: [ray.certificate], grant,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], instanceId: "ray-instance",
    routeSequence: 3, issuedAt: now, expiresAt: new Date(Date.now() + 120_000).toISOString() })
  await peerStore.putWorkspaceCredential({ version: 1, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "original-workspace-secret",
    epoch: 7, updatedAt: now, catalog: { revocations: [] } })
  await peerStore.upsertPeer({ workspaceId, deviceId: "ray-device", personId: "ray-person", endpoint: "ray-endpoint",
    transportSecret: "original-workspace-secret", role: "editor", lastSeen: now, advertisement: bundle })

  const state = await createIdentityDeviceTransfer(root, [profile.certificate], undefined, profile)

  expect(state.components.workspaceRouteRecovery).toMatchObject({ schema: "workspace-route-recovery@2", required: false })
  expect(await readIdentityWorkspaceRouteRecoveryComponent(state)).toEqual({ personId: profile.identity.personId, envelopes: [{ version: 1, workspaceId,
      ownerPersonId: profile.identity.personId, ownerPublicKey: profile.identity.publicKey,
      ownerCertificates: [profile.certificate], transportSecret: "original-workspace-secret", epoch: 7, peers: [bundle],
      revocations: [], deviceRevocations: [], departures: [], ownerHistory: [], ownershipTransfers: [],
      successionVotes: [], successionClaims: [] }] })
})

it("Given a signed route envelope in same-person state, when activation runs on an empty peer store, then retain it pending without trusting peer rows", async () => {
  const profile = await bootstrapIdentity("Owner")
  const workspaceId = "pending-route-workspace"
  const root = createPersonalRoot(profile, await certHashDefault(profile.certificate))
  registerWorkspaceInRoot(root, workspaceId, workspaceId, "grant-hash")
  await confirmIdentityAuthorityFixture(root, [profile.certificate])
  const now = new Date().toISOString()
  const bundle = { advertisement: { signerKeyId: "ray-device", signature: "signed-route", payload: {
    workspaceId, personId: "ray-person", deviceId: "ray-device", endpoint: "ray-endpoint", issuedAt: now,
  } } }
  await peerStore.putWorkspaceCredential({ version: 1, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "original-secret",
    epoch: 3, updatedAt: now, catalog: { revocations: [] } })
  await peerStore.upsertPeer({ workspaceId, deviceId: "ray-device", personId: "ray-person", endpoint: "ray-endpoint",
    transportSecret: "original-secret", role: "editor", lastSeen: now, advertisement: bundle })
  const state = await createIdentityDeviceTransfer(root, [profile.certificate], undefined, profile)
  const envelope = (await readIdentityWorkspaceRouteRecoveryComponent(state)).envelopes[0]

  await peerStore.clear()
  await applyIdentityDeviceTransfer(await readIdentityDeviceTransfer(state, profile.identity.personId), () => {})

  expect(await peerStore.getWorkspaceCredential(workspaceId)).toBeNull()
  expect((await readIdentityWorkspaceRouteRecovery(profile.identity.personId)).envelopes).toContainEqual(envelope)
})

it("Given repeated authority snapshots with changing signed routes, when compacting, then keep the SDK-selected highest route sequence in one envelope", async () => {
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const ray = await bootstrapIdentity("Ray")
  const workspaceId = "route-compaction"
  const now = new Date().toISOString()
  const grant = await createWorkspaceGrant(owner, workspaceId, ray.identity.personId, "editor", 2)
  const common = { certificates: [ray.certificate], grant, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], instanceId: "ray-instance", issuedAt: now,
    expiresAt: new Date(Date.now() + 120_000).toISOString() }
  const older = await createPeerAdvertisement(ray, workspaceId, "old-endpoint", { ...common, routeSequence: 4 })
  const newer = await createPeerAdvertisement(ray, workspaceId, "new-endpoint", { ...common, routeSequence: 9 })
  const base = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "same-secret",
    epoch: 2, peers: [], revocations: [] }

  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: [
    { ...base, peers: [older] }, { ...base, peers: [newer] }, { ...base, peers: [older] },
  ] })
  const value = (await decodedRoutes(component)) as { envelopes: Array<{ peers: unknown[] }> }

  expect(value.envelopes).toHaveLength(1)
  expect(value.envelopes[0]!.peers).toEqual([newer])
})

it("Given compatible signed scope snapshots from before and after a grant update, when normalizing recovery state, then merge the signed ledger through the SDK", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "scope-snapshot-recovery"
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId)
  const memberGrant = async (subjectPersonId: string, grantId: string) => signEnvelope(owner.privateKeys.devicePrivateKey!, {
    kind: "scope-capability-grant", version: 1, scopeId: workspaceId, grantId,
    issuerPersonId: owner.identity.personId, subjectPersonId, capabilities: ["read"], controlEpoch: 1,
  }, owner.device.deviceId)
  const oldGrant = await memberGrant("member-before", "grant-before")
  const newGrant = await memberGrant("member-after", "grant-after")
  const envelope = (grant: unknown) => ({ version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "same-secret",
    epoch: 1, peers: [], revocations: [], scopeAuthoritySnapshot: { genesis, grants: [grant], grantIssuers: [],
      revocations: [], controlTransfers: [] } })

  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId,
    envelopes: [envelope(oldGrant), envelope(newGrant)] })
  const envelopes = ((await decodedRoutes(component)) as { envelopes: Array<{ scopeAuthoritySnapshot: { grants: unknown[] } }> }).envelopes

  expect(envelopes).toHaveLength(1)
  expect(envelopes[0]!.scopeAuthoritySnapshot.grants).toEqual(expect.arrayContaining([oldGrant, newGrant]))
  expect(meshRustRuntime().state.validateScopeAuthority(envelopes[0]!.scopeAuthoritySnapshot, Date.now())).toMatchObject({ scopeId: workspaceId })
})

it("Given a workspace revocation and a newer compatible scope ledger, when restoring saved routes, then merge scope authority and preserve both catalog variants", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "scope-and-catalog-recovery"
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId)
  const grant = async (subjectPersonId: string, grantId: string) => signEnvelope(owner.privateKeys.devicePrivateKey!, {
    kind: "scope-capability-grant", version: 1, scopeId: workspaceId, grantId,
    issuerPersonId: owner.identity.personId, subjectPersonId, capabilities: ["read"], controlEpoch: 1,
  }, owner.device.deviceId)
  const earlierGrant = await grant("earlier-member", "earlier-grant")
  const laterGrant = await grant("later-member", "later-grant")
  const makeEnvelope = (scopeGrant: unknown, catalogRevocations: unknown[]) => ({
    version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "stable-secret",
    epoch: 1, peers: [], revocations: catalogRevocations, scopeAuthoritySnapshot: { genesis, grants: [scopeGrant],
      grantIssuers: [], revocations: [], controlTransfers: [] },
  })
  const workspaceRevocation = { payload: { personId: "revoked-member", epoch: 2 } }
  const envelopes = [makeEnvelope(earlierGrant, []), makeEnvelope(laterGrant, [workspaceRevocation])]
  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: envelopes as never[] })
  const recovered = ((await decodedRoutes(component)) as { envelopes: Array<{ revocations: unknown[]; scopeAuthoritySnapshot: { grants: unknown[] } }> }).envelopes
  expect(recovered).toHaveLength(2)
  expect(recovered.map(value => value.revocations)).toEqual(expect.arrayContaining([[], [workspaceRevocation]]))
  for (const envelope of recovered) {
    expect(envelope.scopeAuthoritySnapshot.grants).toEqual(expect.arrayContaining([earlierGrant, laterGrant]))
  }

  const install = vi.fn(async () => {})
  const mesh = { enrollmentGrant: async () => undefined, recoverWorkspaceAuthority: async () => {},
    prepareInvitation: async () => ({ entries: [], install }) } as never
  await restoreIdentityWorkspaceRoutes({ mesh, envelopes: recovered as never[], workspaceIds: [workspaceId], profile: owner,
    readCredential: async () => null })
  expect(install).toHaveBeenCalledOnce()
})

it.each(["same-secret", "another-secret"])("Given signed snapshots with incompatible genesis and a second key %s, when recovery tries to combine them, then keep both authority variants pending", async secondKey => {
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const stranger = await bootstrapIdentity("Different genesis")
  const workspaceId = "conflicting-scope-snapshot-recovery"
  const genesis = async (profile: typeof owner) => signEnvelope(profile.privateKeys.devicePrivateKey!, {
    kind: "scope-genesis", version: 1, scopeId: workspaceId,
    creator: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: [profile.certificate] }, controlEpoch: 1,
  }, profile.device.deviceId)
  const envelope = async (profile: typeof owner) => ({ version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: profile === owner ? "same-secret" : secondKey,
    epoch: 1, peers: [], revocations: [], scopeAuthoritySnapshot: { genesis: await genesis(profile), grants: [],
      grantIssuers: [], revocations: [], controlTransfers: [] } })

  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: [
    await envelope(owner), await envelope(stranger),
  ] })

  const envelopes = ((await decodedRoutes(component)) as { envelopes: Array<unknown> }).envelopes
  expect(envelopes).toHaveLength(2)
  const probeWorkspaceConnection = vi.fn(async () => true)
  const mesh = { enrollmentGrant: async () => undefined, recoverWorkspaceAuthority: async () => {},
    prepareInvitation: async () => ({ entries: [], install: async () => {} }), probeWorkspaceConnection } as never
  await expect(restoreIdentityWorkspaceRoutes({ mesh, envelopes: envelopes as never[], workspaceIds: [workspaceId], profile: owner,
    readCredential: async () => null })).rejects.toThrow(/multiple saved workspace authorities/i)
  expect(probeWorkspaceConnection).not.toHaveBeenCalled()
})

it("Given an expired but signed route lease, when compacting recovery state, then retain it as a bootstrap contact for SDK handshake revalidation", async () => {
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const ray = await bootstrapIdentity("Ray")
  const workspaceId = "expired-route-bootstrap"
  const issuedAt = new Date(Date.now() - 5 * 60_000).toISOString()
  const grant = await createWorkspaceGrant(owner, workspaceId, ray.identity.personId, "editor", 2)
  const bundle = await createPeerAdvertisement(ray, workspaceId, "ray-bootstrap-endpoint", {
    certificates: [ray.certificate], grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
    instanceId: "ray-instance", routeSequence: 11, issuedAt,
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  })
  const component = await identityWorkspaceRouteRecoveryComponent({ personId: owner.identity.personId, envelopes: [{
    version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "bootstrap-secret", epoch: 2, peers: [bundle], revocations: [],
  }] })

  expect(((await decodedRoutes(component)) as { envelopes: Array<{ peers: unknown[] }> }).envelopes[0]!.peers).toEqual([bundle])
})

it("Given an existing workspace credential with another transport secret, when restoring its saved route, then preserve the credential and refuse invitation delivery", async () => {
  const profile = await bootstrapIdentity("Owner")
  const workspaceId = "route-secret-conflict"
  const now = new Date().toISOString()
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "backup-secret",
    epoch: 4, peers: [], revocations: [] }
  const install = vi.fn(async () => {})
  const prepareInvitation = vi.fn(async () => ({ entries: [], install }))
  const mesh = { enrollmentGrant: async () => undefined, recoverWorkspaceAuthority: async () => {}, prepareInvitation } as never
  const currentCredential = { version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "current-secret",
    epoch: 4, updatedAt: now }

  await expect(restoreIdentityWorkspaceRoutes({ mesh, envelopes: [envelope], workspaceIds: [workspaceId], profile,
    readCredential: async () => currentCredential })).rejects.toThrow(/different transport secret/i)

  expect(prepareInvitation).toHaveBeenCalledOnce()
  expect(install).not.toHaveBeenCalled()
})

it("Given two verified connection keys, when restoring a board, then refuse ambiguous credentials without installing either", async () => {
  const profile = await bootstrapIdentity("Owner")
  const workspaceId = "multiple-live-routes"
  const first = { version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate],
    transportSecret: "first-key", epoch: 1, peers: [] }
  const second = { ...first, transportSecret: "second-key" }
  const install = vi.fn(async () => {})
  const mesh = { prepareInvitation: async () => ({ entries: [], install }) } as never
  await expect(restoreIdentityWorkspaceRoutes({ mesh, envelopes: [first, second], workspaceIds: [workspaceId], profile,
    readCredential: async () => null })).rejects.toThrow(/different|conflict/i)
  expect(install).not.toHaveBeenCalled()
})

it("Given a valid owner connection and an unverifiable saved key variant, when restoring sharing, then ignore the invalid variant before deciding key ambiguity", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "owner-valid-route-variant"
  const valid = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
    transportSecret: "verified-connection", epoch: 1, peers: [] }
  const invalid = { ...valid, transportSecret: "unverified-connection", ownerCertificates: [{ ...owner.certificate,
    signature: "A".repeat(owner.certificate.signature.length) }] }
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  registerWorkspaceInRoot(root, workspaceId, workspaceId, "grant-hash")
  await confirmIdentityAuthorityFixture(root, [owner.certificate])
  const mesh = recoveryPort(owner)
  await expect(mesh.prepareInvitation([invalid], [workspaceId], owner, [])).rejects.toThrow()
  await restoreIdentityWorkspaceRoutes({ mesh, envelopes: [invalid, valid], workspaceIds: [workspaceId], profile: owner,
    readCredential: id => peerStore.getWorkspaceCredential(id) })
  expect(await peerStore.getWorkspaceCredential(workspaceId)).toMatchObject({ transportSecret: valid.transportSecret })
})

it("Given two verifiable saved connection keys, when restoring sharing without an installed credential, then retain the ambiguity instead of silently splitting participants", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "owner-conflicting-valid-routes"
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "first-key", epoch: 1, peers: [] }
  const install = vi.fn()
  await expect(restoreIdentityWorkspaceRoutes({ mesh: { enrollmentGrant: async () => undefined, recoverWorkspaceAuthority: async () => {},
    prepareInvitation: async () => ({ entries: [], install }) } as never,
    envelopes: [envelope, { ...envelope, transportSecret: "second-key" }], workspaceIds: [workspaceId], profile: owner,
    readCredential: async () => null })).rejects.toThrow("Saved connections for this board use different keys")
  expect(install).not.toHaveBeenCalled()
})



it("admits a newly published owner route locally before it crosses the enrollment wire", async () => {
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = "first-published-route"
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId)
  const scopeAuthoritySnapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  await peerStore.putWorkspaceCredential({ version: 1, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "local-connection",
    scopeAuthoritySnapshot, epoch: 1, updatedAt: new Date().toISOString() })
  const fence = await import("../peer/workspacePeerAuthorityFence")
  const guard = vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue()
  try {
    const { envelopes } = await prepareWorkspaceInvitationHost([workspaceId], { endpointId: "owner-endpoint" }, owner, () => {})
    const plan = await recoveryPort(owner).prepareInvitation(envelopes, [workspaceId], owner, [])
    expect(plan.entries[0]?.workspaceId).toBe(workspaceId)
  } finally { guard.mockRestore() }
})
