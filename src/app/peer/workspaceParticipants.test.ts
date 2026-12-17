import { beforeEach, expect, test, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createRecoverableIdentity } from "@meta-uber/mesh-identity"
import { createWorkspaceGrant, createWorkspaceRevocation, createWorkspaceDeparture } from "./meshRecords"
import { readWorkspaceParticipantGrant, readWorkspaceParticipants, readWorkspaceParticipantRenewal } from "./workspaceParticipants"
import { clearMeshTrace, meshTraceSnapshot } from "../../diagnostics/meshTrace"
import type * as AuthorizationModule from "../../runtime/changeAuthorization"
import type { WorkspaceAuthorityRecord } from "./peerStore"
import type { WorkspaceGrant } from "../../domain/model"
const stored = vi.hoisted(() => ({ authority: null as WorkspaceAuthorityRecord | null,
  invalid: false, grants: [] as WorkspaceGrant[], history: [] as Array<{ grant: WorkspaceGrant }> }))
vi.mock("../../runtime/changeAuthorization", async original => ({ ...await original<typeof AuthorizationModule>(), readWorkspaceSigningAuthority: async () => ({ authority: stored.authority, invalid: stored.invalid }) }))
vi.mock("../../domain/proofs", async original => ({ ...await original<Record<string, unknown>>(),
  defaultProofStore: { listGrants: async () => stored.grants } }))
vi.mock("../../runtime/workspaceEngineCheckpoint", () => ({ readWorkspaceEngineAuthorizations: async () => stored.history }))
beforeEach(() => { clearMeshTrace(); resetIdentityStorageForTest(); stored.invalid = false; stored.grants = []; stored.history = []; stored.authority = null })
async function fixture() {
  const owner = await bootstrapIdentity("Owner")
  const editor = (await createRecoverableIdentity("better", "Editor")).profile
  const visitor = (await createRecoverableIdentity("better", "Visitor")).profile
  stored.authority = { version: 1, workspaceId: "board", ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], epoch: 1, updatedAt: new Date().toISOString() }
  stored.grants = [await createWorkspaceGrant(owner, "board", editor.identity.personId, "editor"),
    await createWorkspaceGrant(owner, "board", visitor.identity.personId, "visitor")]
  return { owner, editor, visitor }
}
test("Given stored signed access without transport peers, when reading participants, then retain owner, editor and visitor", async () => {
  const { owner, editor, visitor } = await fixture()
  expect(await readWorkspaceParticipants("board")).toEqual(expect.arrayContaining([
    { personId: owner.identity.personId, role: "owner" }, { personId: editor.identity.personId, role: "editor" },
    { personId: visitor.identity.personId, role: "visitor" },
  ]))
})
test("Given a removed member and a foreign or forged grant, when reading participants, then reject their obsolete or unverified access", async () => {
  const { owner, editor, visitor } = await fixture()
  stored.authority!.catalog = { revocations: [await createWorkspaceRevocation(owner, "board", editor.identity.personId, 2, ["history-head"])] }
  const foreign = await createWorkspaceGrant(owner, "another-board", "foreign", "editor")
  stored.grants.push(foreign, { ...stored.grants[1]!, payload: { ...stored.grants[1]!.payload, personId: "forged" } })
  expect(await readWorkspaceParticipants("board")).toEqual(expect.arrayContaining([{ personId: visitor.identity.personId, role: "visitor" }]))
  expect((await readWorkspaceParticipants("board")).map(person => person.personId)).not.toContain(editor.identity.personId)
  expect((await readWorkspaceParticipants("board")).map(person => person.personId)).not.toContain("foreign")
  expect((await readWorkspaceParticipants("board")).map(person => person.personId)).not.toContain("forged")
})
test("Given invalid durable authority, when participants load, then do not invent membership from retained profile names", async () => {
  await fixture(); stored.invalid = true
  expect(await readWorkspaceParticipants("board")).toEqual([])
})

test("Given a restored history carries a member grant without local proof-store or peer records, when reading participants, then recover that verified member", async () => {
  const { editor } = await fixture()
  stored.history = [{ grant: stored.grants[0]! }]; stored.grants = []
  expect(await readWorkspaceParticipants("board")).toContainEqual({ personId: editor.identity.personId, role: "editor" })
})
test("Given a member left and later received a newer access generation, when reading participants, then reject old access and retain only the renewed grant", async () => {
  const { owner, editor } = await fixture()
  stored.authority!.catalog = { departures: [await createWorkspaceDeparture(editor, "board", 1, ["history-head"], [editor.certificate])] }
  expect((await readWorkspaceParticipants("board")).map(person => person.personId)).not.toContain(editor.identity.personId)
  stored.grants.push(await createWorkspaceGrant(owner, "board", editor.identity.personId, "visitor", 2))
  expect(await readWorkspaceParticipants("board")).toContainEqual({ personId: editor.identity.personId, role: "visitor" })
})

test("Given an admitted peer carries a grant missing from local proof storage, when resolving access, then verify and use it as candidate evidence", async () => {
  const { owner, editor } = await fixture()
  const candidate = await createWorkspaceGrant(owner, "board", editor.identity.personId, "visitor", 2)
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId, candidate)).toEqual(candidate)
})

test("Given a peer grant is older than the latest saved grant, when resolving access, then use the latest verified epoch", async () => {
  const { owner, editor } = await fixture()
  const latest = await createWorkspaceGrant(owner, "board", editor.identity.personId, "visitor", 2)
  stored.grants.push(latest)
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId, stored.grants[0])).toEqual(latest)
})

test("Given the candidate membership grant is revoked, when resolving access, then return no active grant", async () => {
  const { owner, editor } = await fixture()
  const candidate = stored.grants.find(grant => grant.payload.personId === editor.identity.personId)!
  stored.authority!.catalog = { revocations: [await createWorkspaceRevocation(owner, "board", editor.identity.personId, 2, ["history-head"])] }
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId, candidate)).toBeUndefined()
})

test("Given conflicting active grants at one epoch, when storage resolves membership, then fail closed with a bounded diagnostic instead of silently omitting access", async () => {
  const { owner, editor } = await fixture()
  stored.grants.push(await createWorkspaceGrant(owner, "board", editor.identity.personId, "editor"))
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId)).toBeUndefined()
  expect(meshTraceSnapshot()).toContainEqual(expect.objectContaining({ event: "workspace.participant-grant.unavailable",
    workspaceId: "board", peerId: editor.identity.personId, reason: "conflicting-grants", epoch: 1, grantCount: 2 }))
  expect(JSON.stringify(meshTraceSnapshot())).not.toContain('"signature"')
})

test.each(["invalid", "missing"])("Given %s workspace authority, when storage resolves membership, then report the exact failure without inventing access", async state => {
  const { editor } = await fixture()
  if (state === "invalid") stored.invalid = true
  else stored.authority = null
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId)).toBeUndefined()
  expect(meshTraceSnapshot()).toContainEqual(expect.objectContaining({ event: "workspace.participant-grant.unavailable",
    reason: `${state}-authority`, grantCount: 0 }))
})

test.each(["editor", "visitor"] as const)("Given conflicting %s grants, when an owner requests renewal, then retain only the common current role", async role => {
  const { owner, editor } = await fixture()
  stored.grants = [await createWorkspaceGrant(owner, "board", editor.identity.personId, role, 2),
    await createWorkspaceGrant(owner, "board", editor.identity.personId, role, 2)]
  expect(await readWorkspaceParticipantRenewal("board", editor.identity.personId)).toEqual({ role, accessEpoch: 2 })
  expect(await readWorkspaceParticipantGrant("board", editor.identity.personId)).toBeUndefined()
})

test("Given conflicting roles or revoked access, when renewing membership, then require an explicit new access decision", async () => {
  const { owner, editor } = await fixture()
  stored.grants.push(await createWorkspaceGrant(owner, "board", editor.identity.personId, "visitor"))
  expect(await readWorkspaceParticipantRenewal("board", editor.identity.personId)).toBeUndefined()
  stored.grants = [stored.grants[0]!]
  stored.authority!.catalog = { revocations: [await createWorkspaceRevocation(owner, "board", editor.identity.personId, 2, ["head"])] }
  expect(await readWorkspaceParticipantRenewal("board", editor.identity.personId)).toBeUndefined()
})

test("Given a restored owner checkpoint, list verified offline grants without overriding SDK roles", async () => {
  const { owner, editor, visitor } = await fixture()
  const journal = await import("../../storageJournal")
  const fence = await import("./workspacePeerAuthorityFence")
  const policy = await import("../../runtime/workspaceEnginePolicy")
  const { defaultStorage } = await import("../../storage")
  const revision = vi.spyOn(journal, "readWorkspaceRevisionRecord").mockResolvedValue({
    revision: "saved", workspaceEngine: { configuration: JSON.stringify({ localPerson: owner.identity.personId }), bytes: "checkpoint" },
  } as never)
  const current = vi.spyOn(defaultStorage, "readWorkspaceRevision").mockResolvedValue("saved")
  const guard = vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue(undefined)
  const result = vi.spyOn(policy, "evaluateWorkspaceCheckpointInWorker").mockResolvedValue({
    checkpoint: "", invitationMembers: [{ person: visitor.identity.personId, grant: {
      payload: { personId: visitor.identity.personId, workspaceId: "board", role: "editor" },
    } }],
  } as never)
  try {
    expect(await readWorkspaceParticipants("board")).toEqual(expect.arrayContaining([
      { personId: editor.identity.personId, role: "editor" }, { personId: visitor.identity.personId, role: "editor" },
    ]))
  } finally { revision.mockRestore(); current.mockRestore(); guard.mockRestore(); result.mockRestore() }
})
