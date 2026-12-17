import { expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest, signEnvelope } from "../../domain/identity"
import { prepareWorkspaceInvitation } from "./workspaceInvitationInstall"

it("Given a signed invitation history anchor, when preflight runs, then detach it without writes and reject a foreign or forged anchor", async () => {
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("Owner"), workspaceId = "history-invitation"
  const genesis = await signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: [profile.certificate] }, controlEpoch: 1 }, profile.device.deviceId)
  const scopeAuthoritySnapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [], successionTransfers: [] }
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret",
    epoch: 1, peers: [], scopeAuthoritySnapshot }
  const commit = vi.fn(async () => "committed" as const)
  const port = { read: async () => ({ revision: null, previousCredential: null, previousAuthority: null, peers: [] }), commit }
  const prepare = (value: typeof envelope) => prepareWorkspaceInvitation({ envelopes: [value], workspaceIds: [workspaceId],
    grants: [], profile, port, now: Date.now(), assertActive() {} })
  const prepared = await prepare(envelope)
  const anchor = (prepared.entries[0]!.plan.credential as { scopeAuthoritySnapshot?: unknown }).scopeAuthoritySnapshot
  expect(anchor).toEqual(scopeAuthoritySnapshot)
  expect(commit).not.toHaveBeenCalled()
  const wrongScope = await signEnvelope(profile.privateKeys.devicePrivateKey, { ...genesis.payload, scopeId: "another-workspace" }, profile.device.deviceId)
  await expect(prepare({ ...envelope, scopeAuthoritySnapshot: { ...scopeAuthoritySnapshot, genesis: wrongScope } })).rejects.toThrow()
  resetIdentityStorageForTest()
  const stranger = await bootstrapIdentity("Another owner")
  const wrongOwner = await signEnvelope(stranger.privateKeys.devicePrivateKey, { ...genesis.payload,
    creator: { personId: stranger.identity.personId, publicKey: stranger.identity.publicKey, certificates: [stranger.certificate] } }, stranger.device.deviceId)
  await expect(prepare({ ...envelope, scopeAuthoritySnapshot: { ...scopeAuthoritySnapshot, genesis: wrongOwner } })).rejects.toThrow()
  const forged = { ...genesis, signature: "forged" }
  await expect(prepare({ ...envelope, scopeAuthoritySnapshot: { ...scopeAuthoritySnapshot, genesis: forged } })).rejects.toThrow()
  genesis.signature = "modified-after-preflight"
  expect(anchor).not.toEqual(scopeAuthoritySnapshot)
  expect(commit).not.toHaveBeenCalled()
})
