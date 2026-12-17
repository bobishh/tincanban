import type { evaluateWorkspace } from "../../vendor/browser-policy/tincanban_browser_policy.js"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import * as authorityFence from "./workspacePeerAuthorityFence"
import { createOwnerReconnectPort } from "./ownerReconnectPort"

vi.mock("../../runtime/workspaceEngineWorkerClient", () => ({ evaluateWorkspaceInWorker: async (...args: Parameters<typeof evaluateWorkspace>) =>
  (await import("../../vendor/browser-policy/tincanban_browser_policy.js")).evaluateWorkspace(...args) }))
it("Given a verified owner reconnect offer, when installing it, then create the SDK checkpoint once", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: (_name: string, operation: () => Promise<unknown>) => operation() } })
  try {
    resetIdentityStorageForTest()
    const profile = await bootstrapIdentity("Owner"), workspaceId = crypto.randomUUID()
    const envelope = { version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
      ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret", epoch: 1, peers: [] }
    const port = createOwnerReconnectPort({ getProfile: async () => profile, ensureNode: async () => ({ endpointId: "owner-endpoint" }) as never, assertActive() {} })
    const plan = await port.prepareInvitation([envelope], [workspaceId], profile, [])
    await plan.install()
    const { defaultStorage } = await import("../../storage")
    const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
    expect(revision).toBeTruthy()
    await plan.install()
    expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
    // An invite for a later reconnect needs our durable node in addition to the temporary pairing endpoint.
    const fence = vi.spyOn(authorityFence, "assertPeerAuthorityCurrent").mockResolvedValue()
    const [reconnect] = await port.invitationPayload([workspaceId])
    const [temporary] = await port.createGuestAdvertisements([workspaceId], "pairing-endpoint", profile)
    const sequence = reconnect?.peers.find(peer => peer.advertisement.payload.endpoint === "owner-endpoint")
      ?.advertisement.payload.routeSequence ?? 0
    expect(sequence).toBeGreaterThan(temporary!.advertisement.payload.routeSequence ?? 0)
    expect(reconnect?.peers).toContainEqual(expect.objectContaining({
      advertisement: expect.objectContaining({ payload: expect.objectContaining({
        endpoint: "owner-endpoint", deviceId: profile.device.deviceId, workspaceId,
      }) }),
    }))
    expect(fence).toHaveBeenCalledTimes(2)
    const [recovery] = await port.invitationPayload([workspaceId], [], "workspace-listener")
    const routes = recovery!.peers.map(peer => peer.advertisement.payload)
    const live = routes.find(route => route.endpoint === "workspace-listener")
    expect(live?.routeSequence ?? 0).toBeGreaterThan(0)
    expect(routes.find(route => route.endpoint === "owner-endpoint")?.routeSequence).toBeUndefined()
    expect(routes).toHaveLength(2)
    const { profileFromIdentitySeedForDevice } = await import("@meta-uber/mesh-identity")
    const { createDelegatedCertificate, certHashDefault } = await import("../../domain/proofs")
    const { readWorkspaceEngineCheckpoint } = await import("../../storageJournal")
    const phone = await profileFromIdentitySeedForDevice(crypto.getRandomValues(new Uint8Array(32)), "Phone")
    const delegated = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, phone.device.deviceId, phone.device.publicKey, await certHashDefault(profile.certificate))
    const expanded = { ...envelope, ownerCertificates: [delegated, profile.certificate] }
    const update = await port.prepareInvitation([expanded], [workspaceId], profile, [])
    await update.install()
    const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
    expect(checkpoint?.authorityFingerprint).toContain(delegated.signature)
    const configuration = JSON.parse(checkpoint!.configuration)
    expect(configuration.localDevice).toBe(profile.device.deviceId)
    expect(configuration.localPerson).toBe(profile.identity.personId)
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals() }
})

it("Given an enrolled owner device, when signing an editor invitation, then the receiving owner's checkpoint admits the delegated grant", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: (_name: string, operation: () => Promise<unknown>) => operation() } })
  try {
    const { adoptEnrolledIdentity } = await import("../../domain/identity")
    const { createDelegatedCertificate, createWorkspaceGrant, certHashDefault, defaultProofStore } = await import("../../domain/proofs")
    const { createPeerAdvertisement, workspacePeerCapabilities, planInvitationAuthority } = await import("@meta-uber/mesh-workspace")
    const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
    resetIdentityStorageForTest()
    const editor = await bootstrapIdentity("Editor")
    resetIdentityStorageForTest()
    const owner = await bootstrapIdentity("Owner")
    resetIdentityStorageForTest()
    const device = await bootstrapIdentity("Phone")
    const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
      owner.identity.personId, device.device.deviceId, device.device.publicKey, await certHashDefault(owner.certificate))
    await defaultProofStore.putCertificate(await certHashDefault(owner.certificate), owner.certificate)
    const profile = await adoptEnrolledIdentity(owner.identity, certificate)
    const workspaceId = crypto.randomUUID()
    const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
      ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [] }
    const port = createOwnerReconnectPort({ getProfile: async () => profile, ensureNode: async () => ({ endpointId: "phone" }), assertActive() {} })
    const plan = await port.prepareInvitation([envelope], [workspaceId], profile, [])
    await plan.install()
    const [peer] = await port.createGuestAdvertisements([workspaceId], "phone", profile)
    const runtime = await openInvitationReplica({ envelope, peer: peer!, profile, assertActive() {} })
    const grant = await createWorkspaceGrant(profile, workspaceId, editor.identity.personId, "editor")
    const guest = await createPeerAdvertisement(editor, { workspaceId, endpoint: "editor" })
    await runtime.recordInvitation("invite", "editor", { workspaceId, peer: { ...guest, grant, ownerPublicKey: owner.identity.publicKey,
      ownerCertificates: [certificate, owner.certificate] }, capabilities: workspacePeerCapabilities })
    expect(await runtime.invitationGrant("invite", editor.identity.personId, editor.device.deviceId, "editor")).toEqual(grant)

    // Same owner, different device. A valid invitation must not rebind the phone checkpoint.
    const { defaultStorage } = await import("../../storage")
    const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
    const previousDevice = await createPeerAdvertisement(owner, { workspaceId, endpoint: "desktop" })
    const authority = await planInvitationAuthority({ envelope, localPersonId: owner.identity.personId,
      localDeviceId: owner.device.deviceId, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
    await expect(openInvitationReplica({ envelope, peer: previousDevice, profile: owner, restore: true,
      invitationAuthority: authority, invitationRevision: revision, assertActive() {} })).rejects.toThrow("authority update through the engine")
    expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals() }
})
