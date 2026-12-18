import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import * as Automerge from "@automerge/automerge/slim"
import automergeWasm from "@automerge/automerge/automerge.wasm"
import { profileFromIdentitySeedForDevice, signEnvelope } from "../../../vendor/meta-mesh/packages/mesh-identity/src/index"
import { createWorkspaceDoc } from "../../../src/test/boardFixture"
import { createAutomationWorkspaceGrant } from "../../../src/domain/proofs"
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { AutomationReplica, type ReplicaTransport } from "../../../workers/automation/src/replica"
import { createParticipant } from "../src/participant"
import setup from "../../../workers/automation/tests/realRusty.setup"
import { itemCommandSourceBodyHash, prepareItemCommand } from "../../../workers/automation/src/itemCommands"
import { privateTaskApproval, ownerContext } from "../../../workers/automation/tests/privateTaskFixture"
import { handleOwnerApi } from "../../../workers/automation/src/ownerApi"
import { automationBodyHash, createAutomationOwnerRequest } from "../../../src/domain/automationProtocol"
import { ensureRustyWorkspaceScopeAuthority } from "../../../src/app/rusty/rustyIdentityTransport"
import { registerAutomationServiceAccess } from "../../../src/app/automationServiceAccess"
import { initializePolicyBrowserRuntime } from "../../../src/iroh"
import { peerStore } from "../../../src/app/peer/peerStore"

await Automerge.initializeWasm(automergeWasm as unknown as Uint8Array)
await initializePolicyBrowserRuntime()

async function participantFixture() {
  let access: any
  const teardown = await setup({ provide(_key: string, value: unknown) { access = value } } as never)
  const db = new DatabaseSync(":memory:")
  let alarm: number | null = null
  const storage = {
    sql: { exec(query: string, ...args: unknown[]) {
      if (!args.length && query.includes(";")) { db.exec(query); return { toArray: () => [], one: () => { throw new Error("No row") }, [Symbol.iterator]: function* () {} } }
      const rows = db.prepare(query).all(...args as never[])
      return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error("Expected one row"); return rows[0] }, [Symbol.iterator]: () => rows[Symbol.iterator]() }
    } },
    transactionSync<T>(fn: () => T) { db.exec("BEGIN IMMEDIATE"); try { const result = fn(); db.exec("COMMIT"); return result } catch (error) { db.exec("ROLLBACK"); throw error } },
    async getAlarm() { return alarm }, async setAlarm(value: number) { alarm = value }, async deleteAlarm() { alarm = null },
  }
  const secret = "test-only-replica-storage-secret-with-at-least-thirty-two-bytes"
  process.env.EVENT_STORAGE_SECRET = secret
  process.env.IDENTITY_STORAGE_SECRET = secret
  return { access, db, storage, secret, teardown }
}

test("real participant retries a lost Rusty receipt and exposes the durable receipt on its reaction route", async () => {
  const { access, db, storage, secret, teardown } = await participantFixture()
  try {
    const owner = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(27), "Owner", new Uint8Array(32).fill(28))
    const automation = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(29), "Automation", new Uint8Array(32).fill(30))
    const doc = Automerge.from(createWorkspaceDoc("participant-workspace", "Pipeline", owner.identity.personId, "job-search"))
    const board = Object.values(doc.entities).find(value => value.kind === "board")!
    if (board.kind !== "board" || !board.preset) throw new Error("Missing board")
    const bindings = { boardId: board.id, columns: { lead: board.preset.bindings["status.lead"]!, interview: board.preset.bindings["status.interview"]!, rejected: board.preset.bindings["status.rejected"]! },
      fieldIds: { company: board.preset.bindings["field.company"]!, role: board.preset.bindings["field.role"]!, notes: board.preset.bindings["field.notes"]!, sourceText: board.preset.bindings["field.sourceText"]! } }
    const authorityOwner = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] }
    const authority = { genesisOwner: authorityOwner, genesisEpoch: 1, currentOwner: authorityOwner, currentEpoch: 1, ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
    const signed = await signEnvelope(owner.privateKeys.devicePrivateKey, { kind: "workspace-changes" as const, version: 1 as const, workspaceId: doc.id,
      hashes: Automerge.getAllChanges(doc).map(change => Automerge.decodeChange(change).hash), personId: owner.identity.personId, deviceId: owner.device.deviceId }, owner.device.deviceId)
    const authorization = { version: 1 as const, records: [{ signed, publicKey: owner.identity.publicKey, certificates: [owner.certificate], ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }], authority }
    const grant = await createAutomationWorkspaceGrant(owner, doc.id, automation.identity.personId, { version: 1, boardId: board.id, columns: bindings.columns, fieldIds: Object.values(bindings.fieldIds), expiresAt: Date.now() + 60 * 60_000 })
    const blind = { ...access, workspaceId: doc.id, keyEpoch: 1, contentKey: encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    const integrationId = `participant-${crypto.randomUUID()}`
    const participant = createParticipant(integrationId, 1, storage as never)
    const adapters = Reflect.get(participant.coordinator, "adapters") as { replicaTransport: ReplicaTransport }
    let loseReceipt = false
    const transport = { ...adapters.replicaTransport, fetch: async (input: string, init?: RequestInit) => {
      const response = await fetch(input, init)
      if (loseReceipt && init?.method === "PUT" && new URL(input).pathname.includes("/objects/")) { loseReceipt = false; throw new Error("receipt response lost") }
      return response
    } }
    const replica = await AutomationReplica.activate({ version: 1, workspaceId: doc.id, blind, grant, bindings,
      initial: { document: encodeBlindBytes(Automerge.save(doc)), authorization }, transport,
      persist: value => participant.coordinator.saveReplicaState(secret, value) }, automation)
    const receivedAt = "2026-10-16T10:00:00.000Z"
    const event = { source: "website" as const, receivedAt, submission: { message: "Role", contact: "", company: "Example", role: "Engineer" } }
    const classification = { status: "review", reason: "Needs review", source: { type: "website", receivedAt } }
    const source = `export default async (_input, participant) => participant.enqueueItemCommand(${JSON.stringify({ event, classification })})`
    const digest = createHash("sha256").update(source).digest("hex")
    const eventId = createHash("sha256").update(`receipt-retry\0${digest}\0${0}`).digest("base64url")
    const idempotencyKey = await itemCommandSourceBodyHash(event)
    const prepared = await prepareItemCommand({ integrationId, sourceEventId: eventId, idempotencyKey, event, classification }, integrationId)
    const created = await replica.createLead(eventId, { company: "Example", role: "Engineer" }, {})
    db.prepare("INSERT INTO events (event_id, source, source_id, body_hash, payload, status, command_hash, created_at, updated_at) VALUES (?, 'website', ?, ?, '{}', 'processing', ?, ?, ?)").run(eventId, prepared.sourceId, idempotencyKey, prepared.bodyHash, Date.now(), Date.now())
    loseReceipt = true
    await assert.rejects(replica.sync())
    const fresh = createParticipant(integrationId, 1, storage as never)
    const execution = fresh.coordinator
    const authenticated = await Reflect.apply(Reflect.get(execution, "loadAuthenticatedReplicaState"), execution, [secret])
    const restored = await Reflect.apply(Reflect.get(execution, "restoreReplica"), execution, [authenticated, automation, secret]) as AutomationReplica
    await restored.sync()
    db.prepare("UPDATE events SET status = 'applied', result = ? WHERE event_id = ?").run(JSON.stringify({ action: { kind: "created", cardId: created.cardId } }), eventId)
    const result = await fresh.dispatch({ operation: "reaction", epoch: 1, body: { version: 1, runId: "receipt-retry", sourceDigest: digest,
      source, signals: [], participant: { integrationId, epoch: 1 }, capabilities: { operations: ["item-command"], targets: [integrationId] } } }) as { commands: Array<{ changeHash?: string; storageReceipt?: unknown }> }
    assert.equal(result.commands[0]?.changeHash, restored.appliedForRuntime(eventId)?.changeHash, JSON.stringify(result))
    assert.ok(result.commands[0]?.storageReceipt)
    const request = { eventId: "factory-101", ownerPersonId: owner.identity.personId, workspaceId: doc.id,
      columnId: bindings.columns.lead, title: "Editor", body: "Restore the selection" }
    await assert.rejects(restored.createPrivateTask(request), /scope/)
    Automerge.free(doc)
  } finally { db.close(); await teardown?.() }
})

test("owner enrolls a private task participant and retries the same task after a real Rusty sync and restart", async () => {
  const { access, db, storage, secret, teardown } = await participantFixture()
  try {
    const owner = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(27), "Owner", new Uint8Array(32).fill(28))
    const workspaceId = crypto.randomUUID(), integrationId = crypto.randomUUID()
    const origin = "https://automation.example.test"
    const participant = createParticipant(integrationId, 1, storage as never)
    const environment = { EVENT_STORAGE_SECRET: secret, IDENTITY_STORAGE_SECRET: secret, AUTOMATION_OWNER_IDS: owner.identity.personId,
      AUTOMATION: { getByName(id: string) { assert.equal(id, integrationId); return participant.coordinator } } }
    const sendOwner = async (action: "enroll" | "activate", packet?: unknown, expectedStatus = 200) => {
      const bodyHash = packet ? await automationBodyHash(packet) : null
      const binding = { origin, integrationId, workspaceId, action, ...(bodyHash ? { bodyHash } : {}) }
      const ownerRequest = await createAutomationOwnerRequest(await ownerContext(owner, "automation-owner-request", binding),
        { action, integrationId, origin, workspaceId, bodyHash })
      const response = await handleOwnerApi(new Request(`${origin}/v2/integrations/${integrationId}/${packet ? "activation" : "identity"}`,
        { method: packet ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerRequest, packet }) }),
        environment as never, new Headers())
      const result = await response.json()
      assert.equal(response.status, expectedStatus, JSON.stringify(result))
      return result
    }
    const worker = await sendOwner("enroll")
    const approval = await privateTaskApproval(owner, workspaceId, worker)
    const creator = approval.initial.authorization.authority.currentOwner
    const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey,
      { kind: "scope-genesis", version: 1, scopeId: workspaceId, controlEpoch: 1, creator }, owner.device.deviceId)
    const scopeAuthoritySnapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [], successionTransfers: [] }
    await peerStore.putWorkspaceAuthority({ version: 1, workspaceId, ownerPersonId: creator.personId, ownerPublicKey: creator.publicKey,
      genesisOwnerPersonId: creator.personId, ownerCertificates: creator.certificates, catalog: {}, epoch: 1,
      updatedAt: new Date().toISOString(), scopeAuthoritySnapshot })
    const config = { ...access, workspaceId, keyEpoch: 1, contentKey: encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32))),
      cursor: 0, lastUploaded: "" }
    const accepted = await ensureRustyWorkspaceScopeAuthority(owner, config, scopeAuthoritySnapshot)
    await registerAutomationServiceAccess(owner, config, worker, approval.grant, accepted.snapshot, async () => {})
    const packet = { ...approval, blind: { ...config, readToken: "", writeToken: "" },
      initial: { ...approval.initial, scopeAuthoritySnapshot: accepted.snapshot } }
    db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF routing ON automation_registration BEGIN SELECT RAISE(ABORT, 'routing interrupted'); END")
    assert.match((await sendOwner("activate", packet, 422)).error, /routing interrupted/)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM automation_replica").get()?.count, 0)
    db.exec("DROP TRIGGER interrupt")
    assert.equal((await sendOwner("activate", packet)).status, "active")
    const changed = { ...packet, bindings: { ...packet.bindings, columns: { lead: approval.bindings.columns.inbox } } }
    assert.match((await sendOwner("activate", changed, 422)).error, /scope/)
    assert.equal(await participant.coordinator.getRegisteredIntegration(), null)
    const receivedAt = "2026-10-16T10:00:00.000Z"
    const event = { source: "website" as const, receivedAt, submission: { message: "Unauthorized", contact: "", company: "Example", role: "Engineer" } }
    await assert.rejects(participant.coordinator.enqueueItemCommand({ integrationId, sourceEventId: "A".repeat(43),
      idempotencyKey: await itemCommandSourceBodyHash(event), event, classification: {
        status: "review", reason: "Needs review", source: { type: "website", receivedAt },
      } }), /scope/)
    const intake = { eventId: "other", sourceId: "other", bodyHash: "hash", payload: "untrusted" }
    await assert.rejects(participant.coordinator.enqueueEmail(intake), /scope/)
    await assert.rejects(participant.coordinator.enqueueWebsite({ ...intake, nonce: "fake", challengeExpiresAt: Date.now() + 10_000 }), /scope/)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events").get()?.count, 0)
    const open = async (coordinator: typeof participant.coordinator) =>
      await Reflect.apply(Reflect.get(coordinator, "refreshReplica"), coordinator, []) as AutomationReplica
    const restored = await open(participant.coordinator)
    const request = { eventId: "factory-101", ownerPersonId: owner.identity.personId, workspaceId,
      columnId: approval.bindings.columns.inbox, title: "Editor", body: "Restore the selection" }
    const task = await restored.createPrivateTask(request)
    await restored.sync()
    const restart = createParticipant(integrationId, 1, storage as never).coordinator
    const reopened = await open(restart)
    assert.deepEqual(await reopened.createPrivateTask(request), { cardId: task.cardId, duplicate: true })
    await assert.rejects(reopened.createPrivateTask({ ...request, body: "Changed after restart" }), /conflict/)
  } finally { db.close(); await teardown?.() }
})
