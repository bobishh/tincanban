import "fake-indexeddb/auto"
import { expect, it } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant, readInvitationAuthority } from "@meta-uber/mesh-workspace"
import { prepareWorkspaceInvitation } from "./workspaceInvitationInstall"

it("Given a signed invitation, when installation commits at its captured revision, then publish the verified authority once and reject stale retries", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const member = await bootstrapIdentity("Member")
  const workspaceId = crypto.randomUUID(), grant = await createWorkspaceGrant(owner, workspaceId, member.identity.personId, "editor")
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  let revision = "before", writes = 0, committed: string | undefined
  const port = {
    read: async () => ({ revision, previousCredential: null, previousAuthority: null, peers: [] }),
    commit: async (id: string, captured: string | null, plan: Parameters<typeof readInvitationAuthority>[0], operationId: string) => {
      if (committed === operationId) return "unchanged" as const
      if (id !== workspaceId || captured !== revision) return "stale" as const
      expect(readInvitationAuthority(plan).credential.workspaceId).toBe(workspaceId)
      revision = "after"; committed = operationId; writes++; return "committed" as const
    },
  }
  const prepared = await prepareWorkspaceInvitation({ envelopes: [envelope], workspaceIds: [workspaceId], grants: [grant], profile: member, port, now: Date.now(), assertActive() {} })
  await prepared.install()
  await prepared.install()
  expect(writes).toBe(1)
  committed = undefined
  await expect(prepared.install()).rejects.toThrow(/changed/i)
  expect(writes).toBe(1)
})
