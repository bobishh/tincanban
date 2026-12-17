import "fake-indexeddb/auto"
import { expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant, createWorkspaceRevocation, createWorkspaceSuccessionPolicy, createWorkspaceOwnershipTransfer, planInvitationAuthority, prepareInvitationSet } from "@meta-uber/mesh-workspace"

it("Given an invitation containing a signed revocation, when the revoked member imports it, then reject before any authority is published", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const member = await bootstrapIdentity("Member")
  const workspaceId = crypto.randomUUID()
  const grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor", 1)
  const revocation = await createWorkspaceRevocation(owner, workspaceId, member.identity.personId, 2, ["head"])
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [], revocations: [revocation] }
  await expect(planInvitationAuthority({ envelope, localPersonId: member.identity.personId, localDeviceId: member.device.deviceId,
    grant, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })).rejects.toThrow(/revoked/i)
})

it("Given a signed ownership transfer, when the new owner invites a member, then retain the verified owner lineage", async () => {
  resetIdentityStorageForTest()
  const former = await bootstrapIdentity("Former owner")
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("New owner")
  resetIdentityStorageForTest()
  const member = await bootstrapIdentity("Member")
  const workspaceId = crypto.randomUUID()
  const transfer = await createWorkspaceOwnershipTransfer(former, workspaceId, { ...owner.identity, certificates: [owner.certificate] }, ["head"], 2)
  const grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor", 1)
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], ownerHistory: [{ ...former.identity, certificates: [former.certificate] }],
    transportSecret: "secret", epoch: 2, peers: [], ownershipTransfers: [transfer] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: member.identity.personId, localDeviceId: member.device.deviceId,
    grant, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  expect(plan.credential).toMatchObject({ catalog: { ownershipTransfers: [transfer] } })
})

it("Given an existing workspace and a signed transfer, when the new owner sends an invitation, then advance the owner without dropping lineage", async () => {
  resetIdentityStorageForTest()
  const former = await bootstrapIdentity("Former owner")
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("New owner")
  const workspaceId = crypto.randomUUID()
  const transfer = await createWorkspaceOwnershipTransfer(former, workspaceId, { ...owner.identity, certificates: [owner.certificate] }, ["head"], 2)
  const previous = { version: 1, workspaceId, ownerPersonId: former.identity.personId, ownerPublicKey: former.identity.publicKey,
    ownerCertificates: [former.certificate], transportSecret: "secret", epoch: 1, updatedAt: new Date().toISOString(), catalog: {} }
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], ownerHistory: [{ ...former.identity, certificates: [former.certificate] }],
    transportSecret: "secret", epoch: 2, peers: [], ownershipTransfers: [transfer] }
  const grant = transfer.payload.formerOwnerGrant
  const plan = await planInvitationAuthority({ envelope, localPersonId: former.identity.personId, localDeviceId: former.device.deviceId,
    grant, previousCredential: previous, previousAuthority: null, peers: [], now: Date.now() })
  expect(plan.credential).toMatchObject({ ownerPersonId: owner.identity.personId, catalog: { ownershipTransfers: [transfer] } })
  const plans = await prepareInvitationSet({ envelopes: [envelope], workspaceIds: [workspaceId], grants: [grant],
    localPersonId: former.identity.personId, localDeviceId: former.device.deviceId,
    bases: [{ previousCredential: previous, previousAuthority: null, peers: [] }], now: Date.now() })
  expect(plans[0].credential.ownerPersonId).toBe(owner.identity.personId)
})

it("Given an owner-signed succession policy, when preparing an invitation, then retain the verified policy", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  const workspaceId = crypto.randomUUID()
  const policy = await createWorkspaceSuccessionPolicy(owner, workspaceId, null, [], 1)
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [], successionPolicy: policy }
  const plan = await planInvitationAuthority({ envelope, localPersonId: owner.identity.personId, localDeviceId: owner.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  expect(plan.credential).toMatchObject({ catalog: { successionPolicy: policy } })
})

it("Given an invitation with a forged revocation, when importing, then reject the forged authority", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const member = await bootstrapIdentity("Member")
  const workspaceId = crypto.randomUUID()
  const grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor", 1)
  const revocation = await createWorkspaceRevocation(owner, workspaceId, member.identity.personId, 2, ["head"])
  revocation.signature = "A".repeat(86)
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [], revocations: [revocation] }
  await expect(planInvitationAuthority({ envelope, localPersonId: member.identity.personId, localDeviceId: member.device.deviceId,
    grant, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })).rejects.toThrow(/signature/i)
})

it("Given a current signed grant, when preparing an invitation, then retain it in the verified plan", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const member = await bootstrapIdentity("Member")
  const workspaceId = crypto.randomUUID()
  const grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor", 1)
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: member.identity.personId, localDeviceId: member.device.deviceId,
    grant, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  expect(plan.credential).toMatchObject({ workspaceId, localGrant: grant })
})

it("Given a delegated owner inviting an editor, when the stored credential predates the signing device, then the SDK verifies the new grant", async () => {
  const { createDelegatedCertificate, certHashDefault, createWorkspaceGrant } = await import("../../domain/proofs")
  const { createPeerAdvertisement, verifyWorkspaceMemberBundle } = await import("@meta-uber/mesh-workspace")
  const { prepareWorkspaceInvitationHost } = await import("./workspaceInvitationHost")
  const { peerStore } = await import("./peerStore")
  const fence = await import("./workspacePeerAuthorityFence")
  const routes = await import("./workspaceInvitationRoutes")
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const device = await bootstrapIdentity("Second device")
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, device.device.deviceId, device.device.publicKey, await certHashDefault(owner.certificate))
  const profile = { ...device, identity: owner.identity, certificate }
  resetIdentityStorageForTest()
  const editor = await bootstrapIdentity("Editor"), workspaceId = crypto.randomUUID()
  const route = await createPeerAdvertisement(profile, { workspaceId, endpoint: "second-device", certificates: [certificate, owner.certificate] })
  vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue()
  vi.spyOn(routes, "createInvitationRoutes").mockResolvedValue([route])
  vi.spyOn(peerStore, "getWorkspaceCredential").mockResolvedValue({ ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], workspaceId,
    transportSecret: "secret", epoch: 1, scopeAuthoritySnapshot: {} } as never)
  try {
    const { envelopes } = await prepareWorkspaceInvitationHost([workspaceId], { endpointId: "second-device" }, profile, () => {})
    const grant = await createWorkspaceGrant(profile, workspaceId, editor.identity.personId, "editor")
    const guest = await createPeerAdvertisement(editor, { workspaceId, endpoint: "editor" })
    const { ownerPublicKey, ownerCertificates } = envelopes[0]!
    const admitted = await verifyWorkspaceMemberBundle({ ...guest, grant, ownerPublicKey, ownerCertificates }, workspaceId)
    expect(admitted.role).toBe("editor")
  } finally { vi.restoreAllMocks() }
})
