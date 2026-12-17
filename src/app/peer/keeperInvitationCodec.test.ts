import { expect, it } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createKeeperInvitationApproval, createPeerAdvertisement, createWorkspaceGrant } from "@meta-uber/mesh-workspace"

it("Given signed owner and visitor grant, when preparing Keeper approval, then emit the SDK Keeper wire contract", async () => {
  resetIdentityStorageForTest(); const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest(); const guest = await bootstrapIdentity("Keeper")
  const workspaceId = crypto.randomUUID()
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId, endpoint: "owner", certificates: [owner.certificate] })
  const grant = await createWorkspaceGrant(owner, workspaceId, guest.identity.personId, "visitor")
  const authority = { genesisOwner: { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] },
    currentOwner: { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] },
    genesisEpoch: 1, currentEpoch: 1, ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
  const bytes = await createKeeperInvitationApproval({ workspaceId, authority, grant, ownerPeer, archiveAuthority: undefined })
  const result = JSON.parse(new TextDecoder().decode(bytes))
  expect(Object.keys(result).sort()).toEqual(["archiveAuthority", "authority", "grant", "ownerPeer"])
  expect(result.authority).toMatchObject({ workspaceId, document: [], expectedCurrentOwner: authority.currentOwner })
  await expect(createKeeperInvitationApproval({ workspaceId, authority, grant: { ...grant, payload: { ...grant.payload, role: "editor" } }, ownerPeer, archiveAuthority: undefined })).rejects.toThrow()
  await expect(createKeeperInvitationApproval({ workspaceId: "foreign", authority, grant, ownerPeer, archiveAuthority: undefined })).rejects.toThrow()
  await expect(createKeeperInvitationApproval({ workspaceId, authority, grant, ownerPeer, archiveAuthority: { genesis: {} } })).rejects.toThrow()
})
