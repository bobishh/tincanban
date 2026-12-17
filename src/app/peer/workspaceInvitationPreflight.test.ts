import "fake-indexeddb/auto"
import { expect, it } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createPeerAdvertisement, createWorkspaceGrant, createWorkspaceRevocation, prepareInvitationSet } from "@meta-uber/mesh-workspace"

it("Given two signed devices, when an invitation is retried or access is revoked, then preflight is stable and revocation prevents delivery", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest")
  const workspaceId = crypto.randomUUID(), now = Date.now()
  const grant = await createWorkspaceGrant(owner, workspaceId, guest.identity.personId, "editor", 1)
  const route = await createPeerAdvertisement(owner, { workspaceId, endpoint: "owner-endpoint", certificates: [owner.certificate] })
  const envelope = { version: 1, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [route] }
  const input = { envelopes: [envelope], workspaceIds: [workspaceId], grants: [grant], localPersonId: guest.identity.personId,
    localDeviceId: guest.device.deviceId, bases: [{ previousCredential: null, previousAuthority: null, peers: [] }], now }
  const first = await prepareInvitationSet(input)
  const retry = await prepareInvitationSet(input)
  expect(retry.map(plan => plan.credential)).toEqual(first.map(plan => plan.credential))
  expect(first[0].routes).toHaveLength(1)
  const revocation = await createWorkspaceRevocation(owner, workspaceId, guest.identity.personId, 2, ["head"])
  await expect(prepareInvitationSet({ ...input, envelopes: [{ ...envelope, revocations: [revocation] }] })).rejects.toThrow(/revoked/i)
})
