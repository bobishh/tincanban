import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { WasmTincanbanAdmission } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { signEnvelope } from "../domain/identityCrypto"
import { readFile } from "node:fs/promises"
import { bootstrapIdentity, canonicalizeJson, resetIdentityStorageForTest, verifyEnvelope } from "../domain/identity"
import { createDelegatedCertificate, certHashDefault } from "../domain/proofs"
import { profileFromIdentitySeedForDevice, identitySeedFromPrivateKey } from "@meta-uber/mesh-identity"
import { resolveSigningContext } from "../domain/signingContext"
import { createWorkspaceDoc } from "../test/boardFixture"
import { prepareAutomationActivation, type AutomationWorkerIdentity } from "./automation"

beforeEach(resetIdentityStorageForTest)
afterEach(() => vi.useRealTimers())

it("Given owner and job board, when approving Worker, then grants only bound columns and fields", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("automation-test", "Test applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const authority = { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 }
  const packet = await prepareAutomationActivation({ profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1, records: [], authority }, blind: { workspaceId: doc.id },
    worker: { personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey,
      origin: "https://automation.example.test",
      deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate },
    expiresAt: Date.now() + 60_000 })
  expect(packet.grant.payload.role).toBe("automation")
  expect(packet.grant.payload.personId).toBe(worker.identity.personId)
  expect(packet.grant.payload.automation?.columns).toEqual(packet.bindings.columns)
  expect(packet.grant.payload.automation?.fieldIds).toEqual(Object.values(packet.bindings.fieldIds))
  expect(packet.initial.document).toBe("AQ")
  expect(packet.version).toBe(2)
  expect(packet.definition.payload).toMatchObject({
    kind: "automation-definition", version: 1, type: "job-intake", typeVersion: 2,
    parameters: { sources: ["website"] },
    scope: { workspaceId: doc.id, boardId: packet.bindings.boardId, grantId: packet.grant.payload.grantId },
  })
  expect(await verifyEnvelope(packet.definition, owner.device.publicKey)).toBe(true)
  await expect(prepareAutomationActivation({ profile: worker, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1, records: [], authority }, blind: { workspaceId: doc.id },
    worker: { personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey,
      origin: "https://automation.example.test",
      deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate },
    expiresAt: Date.now() + 60_000 })).rejects.toThrow(/owner/i)
})

it("Given explicit job-intake v2 approval, when creating the grant and definition, then source append is the exact added permission", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("automation-v2-test", "Test applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const packet = await prepareAutomationActivation({ profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id },
    worker: { personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey,
      origin: "https://automation.example.test", deviceId: worker.device.deviceId,
      devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate },
    expiresAt: Date.now() + 60_000,
    configuration: { name: "Job intake", type: "job-intake", typeVersion: 2, parameters: { sources: ["website"] } },
  })

  expect(packet.grant.payload.automation?.version).toBe(2)
  expect(packet.definition.payload.typeVersion).toBe(2)
  expect(packet.definition.payload.permissions).toEqual([
    "workspace.read", "board.lead.create", "board.application.advance", "board.application.source.append",
  ])
  expect(await verifyEnvelope(packet.grant, owner.device.publicKey)).toBe(true)
  expect(await verifyEnvelope(packet.definition, owner.device.publicKey)).toBe(true)
})

it("Given an existing paused automation, when activation export retries, then it reuses the public approval and cannot resurrect a deleted instance", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("retry-automation", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const input = { profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1 as const, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: { origin: "https://automation.example.test", integrationId: "intake-retry",
      personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId,
      devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000 }
  const first = await prepareAutomationActivation({ ...input, configuration: {
    name: "Job intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website"] },
  } })
  expect(first.grant.payload.automation?.version).toBe(1)
  expect(first.definition.payload.typeVersion).toBe(1)
  const id = `automation:${first.definition.payload.id}`
  const head = crypto.randomUUID()
  doc.entities[id] = { id, kind: "automation", title: first.definition.payload.name,
    definition: JSON.stringify(first.definition.payload), approval: JSON.stringify({ definition: first.definition, grant: first.grant }),
    executor: { origin: input.worker.origin, personId: worker.identity.personId },
    controls: { [head]: JSON.stringify({ state: "paused", supersedes: [] }) },
    placement: { parentId: first.bindings.boardId, rank: "0/1" }, archivedAt: null,
    createdAt: "2026-10-09T12:00:00.000Z", updatedAt: "2026-10-09T12:00:00.000Z" }
  const retry = await prepareAutomationActivation({ ...input, expiresAt: Date.now() + 120_000 })
  expect(retry.grant).toEqual(first.grant)
  expect(retry.definition).toEqual(first.definition)
  const renewed = await prepareAutomationActivation({ ...input, configuration: {
    name: "Job intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website", "email"] },
  } })
  expect(renewed.grant.payload.grantId).not.toBe(first.grant.payload.grantId)
  expect(renewed.grant.payload.personId).toBe(first.grant.payload.personId)
  expect(renewed.grant.payload.automation?.columns.applied).toBeDefined()
  const record = doc.entities[id]
  if (record.kind !== "automation") throw new Error("Missing record")
  record.controls[crypto.randomUUID()] = JSON.stringify({ state: "deleted", supersedes: [head] })
  await expect(prepareAutomationActivation(input)).rejects.toThrow(/deleted/i)
})

it("keeps the original signed scope order when upgrading standing Automation to membership", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("standing-upgrade", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const input = { profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1 as const, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: { definitionId: "upgrade-intake", origin: "https://automation.example.test",
      personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId,
      devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000 }
  const standing = await prepareAutomationActivation({ ...input, serviceIssuerKeyId: "A".repeat(43) })
  const { automation } = standing.grant.payload
  const fieldIds = [...automation.fieldIds].reverse()
  expect(fieldIds).not.toEqual(automation.fieldIds)
  const grant = await signEnvelope(owner.privateKeys.devicePrivateKey, {
    ...standing.grant.payload, automation: { ...automation, fieldIds },
  }, owner.device.deviceId)
  const id = `automation:${standing.definition.payload.id}`
  doc.entities[id] = { id, kind: "automation", title: standing.definition.payload.name,
    definition: JSON.stringify(standing.definition.payload), approval: JSON.stringify({ definition: standing.definition, grant }),
    executor: { origin: input.worker.origin, personId: worker.identity.personId },
    controls: { [crypto.randomUUID()]: JSON.stringify({ state: "paused", supersedes: [] }) },
    placement: { parentId: standing.bindings.boardId, rank: "0/1" }, archivedAt: null,
    createdAt: "2026-10-15T10:00:00.000Z", updatedAt: "2026-10-15T10:00:00.000Z" }

  const membership = await prepareAutomationActivation({ ...input, membership: true })
  const { service, ...claims } = grant.payload.automation
  expect(membership.grant.payload.automation).toEqual({ ...claims,
    membership: { version: 1, definitionId: service.definitionId } })
})

it("Given an expired paused approval, when owner explicitly renews, then keep typed definition identity and requested expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"))
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("automation-renewal", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const definitionId = "typed-existing"
  const legacyRouteId = "legacy-route"
  const initialExpiry = Date.now() + 1_000
  const requestedExpiry = initialExpiry + 120_000
  const workerDescriptor: AutomationWorkerIdentity = { origin: "https://automation.example.test", integrationId: legacyRouteId, definitionId,
    personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId,
    devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate }
  const input = { profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1 as const, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: workerDescriptor, expiresAt: initialExpiry }
  const initial = await prepareAutomationActivation({ ...input, configuration: {
    name: "Typed intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website", "email"] },
  } })
  expect(initial.definition.payload.id).toBe(definitionId)
  const entityId = `automation:${definitionId}`
  const pausedHead = crypto.randomUUID()
  doc.entities[entityId] = { id: entityId, kind: "automation", title: initial.definition.payload.name,
    definition: JSON.stringify(initial.definition.payload), approval: JSON.stringify({ definition: initial.definition, grant: initial.grant }),
    executor: { origin: workerDescriptor.origin, personId: worker.identity.personId },
    controls: { [pausedHead]: JSON.stringify({ state: "paused", supersedes: [] }) },
    placement: { parentId: initial.bindings.boardId, rank: "0/1" }, archivedAt: null,
    createdAt: "2026-10-15T10:00:00.000Z", updatedAt: "2026-10-15T10:00:00.000Z" }

  const retry = await prepareAutomationActivation({ ...input, expiresAt: requestedExpiry })
  expect(retry.grant).toEqual(initial.grant)
  expect(retry.definition).toEqual(initial.definition)
  expect(doc.entities[entityId]?.controls).toEqual({ [pausedHead]: JSON.stringify({ state: "paused", supersedes: [] }) })

  vi.setSystemTime(new Date(initialExpiry + 1))
  const serviceIssuerKeyId = "A".repeat(43)
  await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"))
  const saved = Automerge.from(doc)
  const authority = { ...owner.identity, certificates: [owner.certificate] }
  const signed = await signEnvelope(owner.privateKeys.devicePrivateKey, {
    kind: "workspace-changes", version: 1, workspaceId: doc.id, hashes: Automerge.getHeads(saved),
    personId: owner.identity.personId, deviceId: owner.device.deviceId,
  }, owner.device.deviceId)
  const fullAdmission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission")
  const standing = await prepareAutomationActivation({ ...input, bytes: Automerge.save(saved), serviceIssuerKeyId,
    authorization: { version: 1, records: [{ signed, publicKey: owner.identity.publicKey, certificates: [owner.certificate],
      ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }],
    authority: { genesisOwner: authority, genesisEpoch: 1, currentOwner: authority, currentEpoch: 1,
      ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] } } }).finally(() => {
    const calls = fullAdmission.mock.calls.length
    fullAdmission.mockRestore()
    Automerge.free(saved)
    expect(calls).toBe(0)
  })
  const { expiresAt, ...scope } = initial.grant.payload.automation!
  expect(expiresAt).toBeGreaterThan(0)
  expect(standing.grant.payload.automation).toEqual({ ...scope,
    service: { version: 1, definitionId, issuerKeyId: serviceIssuerKeyId } })
  expect(standing.definition.payload).toMatchObject({ id: definitionId, parameters: initial.definition.payload.parameters })
  expect(standing.grant.payload.personId).toBe(worker.identity.personId)
  expect(await verifyEnvelope(standing.grant, owner.device.publicKey)).toBe(true)
  const renewed = await prepareAutomationActivation({ ...input, expiresAt: requestedExpiry, configuration: {
    name: "Typed intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website", "email"] },
  } })
  expect(renewed.grant.payload.automation?.expiresAt).toBe(requestedExpiry)
  expect(renewed.grant.payload.automation?.expiresAt).toBeGreaterThan(initial.grant.payload.automation!.expiresAt)
  expect(renewed.definition.payload.id).toBe(definitionId)
  expect(renewed.definition.payload.scope).toMatchObject({ workspaceId: doc.id, boardId: initial.bindings.boardId })
  expect(renewed.grant.payload.personId).toBe(initial.grant.payload.personId)
  expect(renewed.grant.payload.grantId).toBe(renewed.definition.payload.scope.grantId)
  expect(doc.entities[entityId]?.controls).toEqual({ [pausedHead]: JSON.stringify({ state: "paused", supersedes: [] }) })
})

it("Given an expired email approval, when the owner renews website-only access, then validate old scope before narrowing the new grant", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"))
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("automation-narrow-renewal", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const workerDescriptor: AutomationWorkerIdentity = { origin: "https://automation.example.test", integrationId: "renewal-route",
    definitionId: "narrow-renewal", personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey,
    deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate }
  const input = { profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1 as const, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: workerDescriptor, expiresAt: Date.now() + 1_000 }
  const original = await prepareAutomationActivation({ ...input, configuration: {
    name: "Email intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website", "email"] },
  } })
  const entityId = `automation:${workerDescriptor.definitionId}`
  const controlId = crypto.randomUUID()
  const priorApproval = JSON.stringify({ definition: original.definition, grant: original.grant })
  doc.entities[entityId] = { id: entityId, kind: "automation", title: original.definition.payload.name,
    definition: JSON.stringify(original.definition.payload), approval: priorApproval,
    executor: { origin: workerDescriptor.origin, personId: worker.identity.personId },
    controls: { [controlId]: JSON.stringify({ state: "paused", supersedes: [] }) },
    placement: { parentId: original.bindings.boardId, rank: "0/1" }, archivedAt: null,
    createdAt: "2026-10-15T10:00:00.000Z", updatedAt: "2026-10-15T10:00:00.000Z" }

  vi.setSystemTime(new Date(Date.now() + 2_000))
  const renewed = await prepareAutomationActivation({ ...input, expiresAt: Date.now() + 120_000, configuration: {
    name: "Website-only intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["website"] },
  } })
  expect(renewed.grant.payload.automation?.columns.applied).toBeUndefined()
  expect(renewed.grant.payload.grantId).not.toBe(original.grant.payload.grantId)
  expect(doc.entities[entityId]?.kind === "automation" && doc.entities[entityId].approval).toBe(priorApproval)
})

it("Given an owner profile with another device's private key, when preparing activation, then reject before returning signed approval", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("bad-owner-key", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  owner.privateKeys.devicePrivateKey = worker.privateKeys.devicePrivateKey
  await expect(prepareAutomationActivation({ profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: { origin: "https://automation.example.test", personId: worker.identity.personId,
      identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey,
      deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000 })).rejects.toThrow(/key|sign|certificate/i)
})

it("Given an owner device with a certified ancestor, when approving, then sign grant and definition with complete leaf evidence", async () => {
  const root = await bootstrapIdentity("Owner root")
  const seed = await identitySeedFromPrivateKey(root.privateKeys.identityPrivateKey!, root.identity.personId)
  const issuer = await profileFromIdentitySeedForDevice(seed, "Owner issuer", new Uint8Array(32).fill(31))
  const child = await profileFromIdentitySeedForDevice(seed, "Owner delegated device", new Uint8Array(32).fill(47))
  const leaf = await createDelegatedCertificate(issuer.privateKeys.devicePrivateKey, issuer.device.deviceId,
    root.identity.personId, child.device.deviceId, child.device.publicKey, await certHashDefault(issuer.certificate))
  const owner = { ...child, certificate: leaf }
  const doc = createWorkspaceDoc("delegated-owner", "Applications", root.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const authority = { currentOwner: { personId: root.identity.personId,
    publicKey: root.identity.publicKey, certificates: [issuer.certificate] }, currentEpoch: 1 as const }
  const authorization = { version: 1 as const, records: [], authority }
  const packet = await prepareAutomationActivation({ profile: owner, doc, bytes: new Uint8Array([1]), authorization,
    blind: { workspaceId: doc.id }, worker: { origin: "https://automation.example.test", personId: worker.identity.personId,
      identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey,
      deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000,
    configuration: { name: "Delegated intake", type: "job-intake", typeVersion: 1, parameters: { sources: ["email"] } },
    signingContext: (purpose, binding) => resolveSigningContext({ profile: owner, certificates: [leaf, issuer.certificate],
      purpose, binding, authorityRevision: canonicalizeJson(authority), current: async () => ({
        personId: owner.identity.personId, deviceId: owner.device.deviceId, authorityRevision: canonicalizeJson(authority),
      }) }) })
  expect(packet.grant.signerKeyId).toBe(child.device.deviceId)
  expect(packet.definition.signerKeyId).toBe(child.device.deviceId)
  expect(packet.grant.payload.personId).toBe(worker.identity.personId)
  expect(packet.initial.authorization.authority.currentOwner.certificates).toEqual(expect.arrayContaining([leaf, issuer.certificate]))
  expect(packet.initial.authorization.authority.currentOwner.certificates).toHaveLength(2)
  expect(authorization.authority.currentOwner.certificates).toEqual([issuer.certificate])
  expect(await verifyEnvelope(packet.grant, child.device.publicKey)).toBe(true)
  expect(await verifyEnvelope(packet.definition, child.device.publicKey)).toBe(true)
})

it("Given mutable activation inputs, when caller changes them immediately, then sign the original captured intent", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("capture-original", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const bytes = new Uint8Array([1])
  const workerDescriptor: AutomationWorkerIdentity = { origin: "https://automation.example.test", personId: worker.identity.personId,
    identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey,
    deviceCertificate: worker.certificate }
  const configuration = { name: "Original intake", type: "job-intake" as const, typeVersion: 1 as const,
    parameters: { sources: ["website", "email"] as Array<"website" | "email"> } }
  const blind = { workspaceId: doc.id }
  const authority = { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 }
  const input = { profile: owner, doc, bytes, authorization: { version: 1 as const, records: [], authority }, blind,
    worker: workerDescriptor, expiresAt: Date.now() + 60_000, configuration }
  const pending = prepareAutomationActivation(input)
  workerDescriptor.personId = "mutated-person"
  workerDescriptor.origin = "https://mutated.example.test"
  configuration.name = "Mutated intake"
  configuration.parameters.sources.splice(0, 2, "website")
  doc.id = "mutated-workspace"
  blind.workspaceId = "mutated-workspace"
  bytes[0] = 9
  const packet = await pending
  expect(packet.workspaceId).toBe("capture-original")
  expect(packet.definition.payload.id).toBe(worker.identity.personId)
  expect(packet.definition.payload.name).toBe("Original intake")
  expect(packet.definition.payload.parameters.sources).toEqual(["website", "email"])
  expect(packet.grant.payload.personId).toBe(worker.identity.personId)
  expect(packet.initial.document).toBe("AQ")
})

it("Given owner authority changes while signer resolves, when approval resumes, then reject stale owner authority", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("stale-authority", "Applications", owner.identity.personId, "job-search")
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const other = "different-owner"
  const authority = { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 }
  const snapshot = canonicalizeJson(authority)
  let entered!: () => void
  let release!: () => void
  const atSigner = new Promise<void>(resolve => { entered = resolve })
  const holdSigner = new Promise<void>(resolve => { release = resolve })
  let first = true
  const signingContext = async (purpose: string, binding: Record<string, string | number>) => {
    if (first) { first = false; entered(); await holdSigner }
    return resolveSigningContext({ profile: owner, certificates: [owner.certificate], purpose, binding,
      authorityRevision: snapshot, current: async () => ({ personId: owner.identity.personId, deviceId: owner.device.deviceId,
        authorityRevision: canonicalizeJson(authority) }) })
  }
  const pending = prepareAutomationActivation({ profile: owner, doc, bytes: new Uint8Array([1]),
    authorization: { version: 1 as const, records: [], authority }, blind: { workspaceId: doc.id },
    worker: { origin: "https://automation.example.test", personId: worker.identity.personId,
      identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId, devicePublicKey: worker.device.publicKey,
      deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000,
    configuration: { name: "Current approval", type: "job-intake", typeVersion: 1, parameters: { sources: ["email"] } },
    signingContext })
  await atSigner
  authority.currentOwner.personId = other
  release()
  await expect(pending).rejects.toThrow(/stale|authority/i)
})

it("Given a private task inbox, when approving Factory, then sign only one active column on a compatible private board", async () => {
  const owner = await bootstrapIdentity("Owner")
  const doc = createWorkspaceDoc("factory-board", "Private", owner.identity.personId, "blank")
  const board = Object.values(doc.entities).find(entity => entity.kind === "board")!
  const [first, archived, archive] = Object.values(doc.entities).filter(entity => entity.kind === "column")
  board.archiveColumnId = archive!.id
  archived!.archivedAt = "2026-10-15T10:00:00.000Z"
  const configuration = { name: "Factory", type: "private-task", typeVersion: 1, parameters: {} }
  const { automationBoardDescription } = await import("./automation")
  expect(automationBoardDescription(doc, configuration).inboxes).toMatchObject([{ id: first!.id, title: first!.title }])
  resetIdentityStorageForTest()
  const worker = await bootstrapIdentity("Automation")
  const input = { profile: owner, doc, bytes: new Uint8Array([1]), membership: true, configuration, inboxColumnId: first!.id,
    authorization: { version: 1 as const, records: [], authority: { currentOwner: { personId: owner.identity.personId }, currentEpoch: 1 } },
    blind: { workspaceId: doc.id }, worker: { definitionId: "factory", origin: "https://automation.example.test",
      personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId,
      devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate }, expiresAt: Date.now() + 60_000 }
  const packet = await prepareAutomationActivation(input)
  expect(packet.bindings).toEqual({ boardId: board.id, columns: { inbox: first!.id }, fieldIds: {} })
  expect(packet.grant.payload.automation).toEqual({ version: 1, boardId: board.id, columns: { inbox: first!.id },
    fieldIds: [], membership: { version: 1, definitionId: "factory" } })
  expect(packet.definition.payload).toMatchObject({ ...configuration, permissions: ["workspace.read", "board.item.create"] })
  expect(await verifyEnvelope(packet.definition, owner.device.publicKey)).toBe(true)
  expect(await verifyEnvelope<typeof packet.grant.payload>(packet.grant, owner.device.publicKey)).toBe(true)
  for (const inboxColumnId of [undefined, archived!.id, archive!.id, "different-board"]) {
    await expect(prepareAutomationActivation({ ...input, inboxColumnId })).rejects.toThrow(/inbox/i)
  }
  await expect(prepareAutomationActivation({ ...input, membership: false })).rejects.toThrow(/membership/i)
  board.cardPresentation = { titleFieldIds: ["company"] }
  expect(() => automationBoardDescription(doc, configuration)).toThrow(/field/i)
  delete board.cardPresentation
  board.publicationOrigin = "https://public.example"
  await expect(prepareAutomationActivation(input)).rejects.toThrow(/private/i)
  const { registerConnectionServiceAccess } = await import("./automationActivation")
  const { grant, definition } = packet
  const id = `automation:${definition.payload.id}`
  doc.entities[id] = { id, kind: "automation", title: definition.payload.name, definition: JSON.stringify(definition.payload),
    approval: JSON.stringify({ definition, grant }), executor: { personId: input.worker.personId, origin: input.worker.origin },
    controls: { [crypto.randomUUID()]: JSON.stringify({ state: "active", supersedes: [] }) },
    placement: { parentId: board.id, rank: "0/1" }, archivedAt: null, createdAt: board.createdAt, updatedAt: board.updatedAt }
  const workspace = { getCurrentProfile: () => owner, readWorkspaceDoc: async () => doc }
  const role = vi.spyOn(await import("../runtime/changeAuthorization"), "workspaceRole").mockResolvedValue("owner")
  const retry = () => registerConnectionServiceAccess(workspace, input.worker, { ...packet, blind: undefined,
    mesh: { version: 1, routes: [{ relayUrl: "https://relay.example", peer: { advertisement: {} } }] } }, () => {})
  try {
    await expect(retry()).rejects.toThrow("Select an active private board")
    delete board.publicationOrigin
    board.archiveColumnId = first!.id
    await expect(retry()).rejects.toThrow(/inbox/i)
    board.archiveColumnId = archive!.id
    await expect(retry()).resolves.toBeUndefined()
  } finally { role.mockRestore() }
})
