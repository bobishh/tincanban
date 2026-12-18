import { expect, it } from "vitest"
import { BrowserIdentityStore, signEnvelope, verifyEnvelope } from "@meta-uber/mesh-identity"
import { createAutomationMembershipGrant, createAutomationWorkspaceGrant, createStandingAutomationWorkspaceGrant,
  parseAutomationGrantScope, parseAutomationMembershipScope, parseStandingAutomationGrantScope } from "./automationGrant"
import { verifyWorkspaceGrant } from "@meta-uber/mesh-workspace"

const boardScope = () => ({ version: 2 as const, boardId: "board", columns: {
  lead: "lead", applied: "applied", interview: "interview", rejected: "rejected",
}, fieldIds: ["company", "source"] })
const scope = () => ({ ...boardScope(), expiresAt: Date.now() + 60_000 })

it("Given an approved scope and retained grant ID, when signing twice, then issue identical grants without changing permissions", async () => {
  const owner = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), signatureDomain: "MATCH/1" }).bootstrap("Owner")
  const intent = { workspaceId: "workspace", personId: "automation-person", scope: scope(), grantId: crypto.randomUUID() }
  const first = await createAutomationWorkspaceGrant(owner, intent)
  const second = await createAutomationWorkspaceGrant(owner, intent)
  expect(first).toEqual(second)
  expect(first.payload.automation).toEqual(intent.scope)
  expect(first.payload.role).toBe("automation")
  expect(await verifyEnvelope(first, owner.device.publicKey)).toBe(true)
  const authority = { workspaceId: intent.workspaceId, personId: intent.personId,
    ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate] }
  await expect(verifyWorkspaceGrant(first, authority)).resolves.toBe("automation")
  const forged = structuredClone(first)
  forged.payload.automation!.fieldIds.push("not-approved")
  await expect(verifyWorkspaceGrant(forged, authority)).rejects.toThrow()
  intent.scope.fieldIds.push("not-approved")
  expect(first.payload.automation!.fieldIds).toEqual(["company", "source"])
})

it("Given bounded protocol scopes, when parsing repeatedly, then preserve exact scope and reject every added key", () => {
  for (const version of [1, 2] as const) for (const fieldCount of [0, 1, 127, 128]) {
    const input = { ...scope(), version, fieldIds: Array.from({ length: fieldCount }, (_, i) => `field-${i}`) }
    expect(parseAutomationGrantScope(parseAutomationGrantScope(input))).toEqual(input)
    expect(() => parseAutomationGrantScope({ ...input, extra: true })).toThrow()
    expect(() => parseAutomationGrantScope({ ...input, columns: { ...input.columns, extra: "other" } })).toThrow()
  }
  const input = scope()
  for (const invalid of [
    { ...input, expiresAt: 0 },
    { ...input, fieldIds: ["same", "same"] },
    { ...input, fieldIds: Array.from({ length: 129 }, (_, i) => `field-${i}`) },
    { ...input, columns: { ...input.columns, rejected: input.columns.lead } },
  ]) expect(() => parseAutomationGrantScope(invalid)).toThrow()
})

it("Given explicit standing service permission, when parsing it, then retain its exact service binding", () => {
  const { expiresAt, ...boardScope } = scope()
  const service = { version: 1, definitionId: "job-intake", issuerKeyId: "A".repeat(43) }
  const standing = { ...boardScope, service }

  expect(parseStandingAutomationGrantScope(standing)).toEqual(standing)
  expect(() => parseStandingAutomationGrantScope({ ...standing, expiresAt })).toThrow()
  expect(() => parseStandingAutomationGrantScope(boardScope)).toThrow()
  expect(() => parseStandingAutomationGrantScope({ ...standing, service: { ...service, definitionId: "" } })).toThrow()
  expect(() => parseStandingAutomationGrantScope({ ...standing, service: { ...service, issuerKeyId: "" } })).toThrow()
  expect(() => parseAutomationGrantScope(standing, expiresAt - 1)).toThrow()
  expect(() => parseAutomationGrantScope({ ...boardScope, expiresAt }, expiresAt)).toThrow()
})

it("Given a standing workspace member, when signing its approval, then the grant covers the exact command scope", async () => {
  const owner = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), signatureDomain: "MATCH/1" }).bootstrap("Owner")
  const { expiresAt, ...board } = scope()
  const membership = { version: 1 as const, definitionId: "job-intake" }
  const approved = { ...board, membership }
  expect(parseAutomationMembershipScope(approved)).toEqual(approved)
  expect(() => parseAutomationMembershipScope({ ...approved, expiresAt })).toThrow()
  expect(() => parseAutomationMembershipScope({ ...approved, membership: { ...membership, issuerKeyId: "A".repeat(43) } })).toThrow()
  const intent = { workspaceId: "workspace", personId: "existing-participant", scope: approved, grantId: crypto.randomUUID() }
  const grant = await createAutomationMembershipGrant(owner, intent)
  expect(grant).toEqual(await createAutomationMembershipGrant(owner, intent))
  expect(await verifyEnvelope(grant, owner.device.publicKey)).toBe(true)
  await expect(verifyWorkspaceGrant(grant, { workspaceId: intent.workspaceId, personId: intent.personId,
    ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate] })).resolves.toBe("automation")
})

it("Given approval of a service, when the owner signs it, then retain one signed grant with the exact executor and issuer", async () => {
  const owner = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), signatureDomain: "MATCH/1" }).bootstrap("Owner")
  const intent = { workspaceId: "workspace", personId: "existing-participant", accessEpoch: 4, grantId: crypto.randomUUID(),
    scope: { ...boardScope(), service: { version: 1 as const, definitionId: "job-intake", issuerKeyId: "A".repeat(43) } } }
  const first = await createStandingAutomationWorkspaceGrant(owner, intent)
  expect(first).toEqual(await createStandingAutomationWorkspaceGrant(owner, intent))
  expect(await verifyEnvelope(first, owner.device.publicKey)).toBe(true)
  expect(first.payload).toMatchObject({ grantId: intent.grantId, role: "automation",
    personId: intent.personId, workspaceId: intent.workspaceId, accessEpoch: 4, automation: intent.scope })
  expect(first.payload.automation).not.toHaveProperty("expiresAt")
})

it("Given a signer that broadens the requested scope, when issuing a grant, then reject the changed signed payload", async () => {
  const owner = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), signatureDomain: "MATCH/1" }).bootstrap("Owner")
  await expect(createAutomationWorkspaceGrant(owner, {
    workspaceId: "workspace", personId: "automation-person", scope: scope(),
  }, {
    personId: owner.identity.personId, deviceId: owner.device.deviceId, publicKey: owner.identity.publicKey,
    certificates: [owner.certificate],
    sign: payload => signEnvelope(owner.privateKeys.devicePrivateKey, {
      ...payload, automation: { ...scope(), fieldIds: ["not-approved"] },
    }, owner.device.deviceId),
  })).rejects.toThrow(/authorization/i)
})

it("Given private task membership, when parsing the grant, then allow one inbox and no fields or other access modes", () => {
  const board = { version: 1, boardId: "board", columns: { inbox: "todo" }, fieldIds: [] }
  const approved = { ...board, membership: { version: 1, definitionId: "factory" } }
  expect(parseAutomationMembershipScope(approved)).toEqual(approved)
  for (const patch of [{ version: 2 }, { columns: { inbox: " " } }, { columns: { inbox: "todo", lead: "lead" } },
    { fieldIds: ["company"] }, { sources: ["email"] }]) {
    expect(() => parseAutomationMembershipScope({ ...approved, ...patch })).toThrow()
  }
  expect(() => parseAutomationGrantScope({ ...board, expiresAt: Date.now() + 60_000 })).toThrow()
  expect(() => parseStandingAutomationGrantScope({ ...board, service: { ...approved.membership, issuerKeyId: "A".repeat(43) } })).toThrow()
})
