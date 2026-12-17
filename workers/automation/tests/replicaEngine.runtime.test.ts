import { authenticateReplicaState as openFixtureState, encryptReplicaValue as sealFixtureState } from "../src/replicaStateCipher";

const fixtureStorageSecret = "authenticated-workerd-fixture-secret-at-least-thirty-two-bytes";
async function authenticatedFixture(serialized: string) {
  const ciphertext = await sealFixtureState(fixtureStorageSecret, "fixture-integration", "state", serialized);
  return openFixtureState(fixtureStorageSecret, "fixture-integration", ciphertext);
}
import { describe, expect, inject, it, vi } from "vitest"
import { env } from "cloudflare:workers"
import { runInDurableObject } from "cloudflare:test"
import { AutomationCoordinator } from "../src/coordinator"
import { BrowserWorkspaceRuntime, createPeerAdvertisement, createWorkspaceDeviceRevocation, workspacePeerCapabilities } from "@meta-uber/mesh-workspace"
import { evaluateWorkspace } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js"
import * as Automerge from "@automerge/automerge/slim"
import automergeWasm from "@automerge/automerge/automerge.wasm"
import { profileFromIdentitySeedForDevice, signEnvelope } from "../../../vendor/meta-mesh/packages/mesh-identity/src/index"
import { createWorkspaceDoc } from "../../../src/test/boardFixture"
import { createAutomationWorkspaceGrant } from "../../../src/domain/proofs"
import * as identity from "../../../src/domain/identity"
import { rustyHash as blindHash, rustyObjectId as blindObjectId, canonicalRustyJson as canonicalBlindJson,
  type RustyStorageReceipt as BlindReceipt, decodeBlindBytes, encodeBlindBytes, type BlindObject }
  from "@meta-uber/mesh-replication/rusty-replica"
import { AutomationReplica, type AutomationActivationPacket, type ReplicaTransport } from "../src/replica"
import { authenticateReplicaState, encryptReplicaValue } from "../src/replicaStateCipher"

await Automerge.initializeWasm(automergeWasm as unknown as Uint8Array)

const realRusty = inject("realRustyAccess")

function hashesWorkspaceDocument(input: BufferSource, document: string): boolean {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input)
  const raw = decodeBlindBytes(document)
  return (bytes.length === raw.length && bytes.every((byte, index) => byte === raw[index])) ||
    new TextDecoder().decode(bytes).includes(document)
}

async function fixture() {
  const owner = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(27), "Owner", new Uint8Array(32).fill(28))
  const automation = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(29), "Automation", new Uint8Array(32).fill(30))
  const doc = Automerge.from(createWorkspaceDoc("engine-contract-workspace", "Pipeline", owner.identity.personId, "job-search"), {
    actor: [...decodeBlindBytes(owner.device.deviceId)].map(byte => byte.toString(16).padStart(2, "0")).join(""),
  })
  const board = Object.values(doc.entities).find(value => "kind" in value && value.kind === "board")
  if (!board || !("kind" in board) || board.kind !== "board") throw new Error("Fixture board missing")
  const bindings = {
    boardId: board.id,
    columns: { lead: board.preset!.bindings["status.lead"]!, interview: board.preset!.bindings["status.interview"]!,
      rejected: board.preset!.bindings["status.rejected"]! },
    fieldIds: { company: board.preset!.bindings["field.company"]!, role: board.preset!.bindings["field.role"]!,
      notes: board.preset!.bindings["field.notes"]!, sourceText: board.preset!.bindings["field.sourceText"]! },
  }
  const ownerAuthority = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] }
  const authority = { genesisOwner: ownerAuthority, genesisEpoch: 1, currentOwner: ownerAuthority, currentEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
  const proof = await signEnvelope(owner.privateKeys.devicePrivateKey, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: doc.id,
    hashes: Automerge.getAllChanges(doc).map(change => Automerge.decodeChange(change).hash),
    personId: owner.identity.personId, deviceId: owner.device.deviceId,
  }, owner.device.deviceId)
  const authorization = { version: 1 as const, records: [{ signed: proof, publicKey: owner.identity.publicKey,
    certificates: [owner.certificate], ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }], authority }
  const grant = await createAutomationWorkspaceGrant(owner, doc.id, automation.identity.personId, {
    version: 1, boardId: board.id, columns: bindings.columns, fieldIds: Object.values(bindings.fieldIds), expiresAt: Date.now() + 60 * 60_000,
  })
  const service = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", service.publicKey))
  const servicePublicKey = encodeBlindBytes(publicKey)
  const serviceId = await blindHash(publicKey)
  const key = crypto.getRandomValues(new Uint8Array(32))
  const blind = { origin: "https://rusty.example.test", scopeId: "opaque-scope", servicePublicKey, readToken: "read", writeToken: "write",
    policyRevision: 1, workspaceId: doc.id, keyEpoch: 1, contentKey: encodeBlindBytes(key), cursor: 0, lastUploaded: "" }
  const persisted: string[] = []
  const receipts = new Map<string, BlindReceipt>()
  const uploads: Array<{ object: BlindObject; requestId: string }> = []
  let sequence = 0
  let loseNextReceipt = false
  const transport: ReplicaTransport = {
    inventory: async (_access, cursor) => ({ objects: [], cursor, hasMore: false }),
    download: async () => { throw new Error("No remote objects expected") },
    upload: async (access, object, requestId) => {
      if (!requestId) throw new Error("Replica engine must supply stable request ID")
      uploads.push({ object: structuredClone(object), requestId })
      const prior = receipts.get(requestId)
      if (prior) return prior
      const payload = { kind: "blind-storage-receipt" as const, version: 2 as const, serviceId, scopeId: access.scopeId,
        keyEpoch: object.keyEpoch, objectId: await blindObjectId(object), sequence: ++sequence,
        policyRevision: access.policyRevision, requestId }
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", service.privateKey,
        new TextEncoder().encode(`RUSTY/2/${payload.kind}\0${canonicalBlindJson(payload)}`)))
      const receipt = { payload, signerKeyId: serviceId, signature: encodeBlindBytes(signature) }
      receipts.set(requestId, receipt)
      if (loseNextReceipt) { loseNextReceipt = false; throw new Error("durable receipt response lost") }
      return receipt
    },
  }
  transport.fetch = async (input, init) => {
    const url = new URL(String(input))
    const objectId = url.pathname.match(/\/objects\/([^/]+)$/)?.[1]
    if (init?.method === "PUT" && objectId) {
      const requestId = new Headers(init.headers).get("X-Rusty-Request-Id") ?? undefined
      return Response.json(await transport.upload(blind, JSON.parse(String(init.body)), requestId,
        Number(url.searchParams.get("observedSequence") ?? 0)))
    }
    if (objectId) return Response.json(await transport.download(blind, objectId))
    return Response.json(await transport.inventory(blind, Number(url.searchParams.get("after") ?? 0)))
  }
  const packet: AutomationActivationPacket = { version: 1, workspaceId: doc.id, blind, grant, bindings,
    initial: { document: encodeBlindBytes(Automerge.save(doc)), authorization, chat: null },
    persist: async value => { persisted.push(value) }, transport }
  Automerge.free(doc)
  return { owner, automation, packet, persisted, receipts, uploads,
    loseNextReceipt: () => { loseNextReceipt = true },
    get uploadCount() { return sequence } }
}

describe("AutomationReplica shared engine contract in workerd", () => {
  it("persists an admitted worker device revocation before stopping after restart", async () => {
    const data = await fixture()
    let replica = await AutomationReplica.activate(data.packet, data.automation)
    const guard = async () => {}
    const store = Reflect.apply(Reflect.get(replica, "workspaceCheckpointStore"), replica, [guard])
    const runtime = new BrowserWorkspaceRuntime({ workspace: data.packet.workspaceId, config: null, initialSnapshot: null,
      storage: store, policy: { evaluateWorkspace }, blobs: { async readRange() { return undefined }, async putStream() {} },
      handshake: () => undefined, connect: async () => { throw new Error("Unexpected peer connection") } })
    const doc = Automerge.load<ReturnType<typeof createWorkspaceDoc>>(decodeBlindBytes(data.packet.initial.document))
    const revocation = await createWorkspaceDeviceRevocation(data.owner, data.packet.workspaceId,
      data.automation.identity.personId, data.automation.device.deviceId, Automerge.getHeads(doc), [data.owner.certificate])
    Automerge.free(doc)
    const authority = data.packet.initial.authorization.authority
    const snapshot = { workspaceId: data.packet.workspaceId, genesisOwner: authority.genesisOwner, genesisEpoch: authority.genesisEpoch,
      expectedCurrentOwner: authority.currentOwner, document: [], ownershipTransfers: authority.ownershipTransfers,
      successionClaims: authority.successionClaims, revocations: authority.revocations,
      deviceRevocations: [...authority.deviceRevocations, { record: revocation.record, signer: revocation.authority }], departures: authority.departures }
    await runtime.dispatch({ type: "authority", snapshot }, { project: false })
    await expect(replica.createLead("denied-after-revoke", { company: "No", role: "No" }, {})).rejects.toThrow()
    const secret = "test-secret-with-at-least-thirty-two-bytes"
    const sealed = await encryptReplicaValue(secret, "authority-restart", "state", data.persisted.at(-1)!)
    await expect(AutomationReplica.restore(await authenticateReplicaState(secret, "authority-restart", sealed),
      data.automation, async value => { data.persisted.push(value) }, data.packet.transport)).rejects.toThrow()
  })
  it("Given an older peer frame loses its ACK, when a later event is authored and the peer retries, then ACK evidence covers only its own frame", async () => {
    const data = await fixture()
    const observed = vi.fn<NonNullable<ReplicaTransport["meshReceiptVerified"]>>(async () => {})
    data.packet.transport!.meshReceiptVerified = observed
    let replica = await AutomationReplica.activate(data.packet, data.automation)
    const guard = async () => {}
    const member = await createPeerAdvertisement(data.owner, data.packet.workspaceId, "peer-endpoint")
    const handshake = { workspaceId: data.packet.workspaceId, peer: member, capabilities: workspacePeerCapabilities }
    let loseAck = false, lostFrameId = ""
    const openRuntime = () => new BrowserWorkspaceRuntime({ workspace: data.packet.workspaceId, config: null, initialSnapshot: null,
      storage: Reflect.apply(Reflect.get(replica, "workspaceCheckpointStore"), replica, [guard]), policy: { evaluateWorkspace }, blobs: { async readRange() { return undefined }, async putStream() {} }, handshake: () => handshake,
      connect: async endpoint => ({ remoteEndpointId: endpoint, async acceptStream() { throw new Error("Unexpected input") },
        async openStream() { let id = ""; return { async send(bytes: Uint8Array) { id = JSON.parse(new TextDecoder().decode(bytes)).id },
          async closeSend() {}, async readRaw() { if (loseAck) { lostFrameId = id; loseAck = false; throw new Error("peer ACK lost") }
            return new TextEncoder().encode(JSON.stringify({ ack: id })) }, async reset() {} } }, async close() {} }),
      onPeerAck: async () => { await Reflect.apply(Reflect.get(replica, "flushPendingPeerDelivery"), replica, [guard]) },
    })
    let runtime = openRuntime()
    await runtime.dispatch({ type: "peerRoute", endpoint: "peer-endpoint", handshake }, { project: false })
    await runtime.flushPeer("peer-endpoint")
    observed.mockClear()
    await replica.createLead("old-peer-event", { company: "First", role: "Engineer" }, {})
    loseAck = true
    await expect(runtime.flushPeer("peer-endpoint")).rejects.toThrow()
    expect(lostFrameId).toBeTruthy()
    await replica.createLead("new-peer-event", { company: "Second", role: "Engineer" }, {})
    const secret = "test-secret-with-at-least-thirty-two-bytes"
    const sealed = await encryptReplicaValue(secret, "peer-restart", "state", data.persisted.at(-1)!)
    replica = await AutomationReplica.restore(await authenticateReplicaState(secret, "peer-restart", sealed),
      data.automation, async value => { data.persisted.push(value) }, data.packet.transport)
    runtime = openRuntime()
    await runtime.flushPeer("peer-endpoint")
    const olderReceipt = observed.mock.calls.find(call => call[0].frameId === lostFrameId)
    expect(olderReceipt?.[1]["old-peer-event"]?.changeHash).toBeTruthy()
    expect(olderReceipt?.[1]["new-peer-event"]).toBeUndefined()
    expect(observed.mock.calls.filter(call => Boolean(call[1]["old-peer-event"]?.changeHash))).toHaveLength(1)
    expect(observed.mock.calls.filter(call => Boolean(call[1]["new-peer-event"]?.changeHash))).toHaveLength(1)
  })
  it("Given an older queued mirror object, when another event is authored before retry, then its receipt covers only the older event", async () => {
    const data = await fixture()
    const observed = vi.fn<NonNullable<ReplicaTransport["receiptVerified"]>>(async () => {})
    data.packet.transport!.receiptVerified = observed
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    await replica.createLead("older", { company: "First", role: "Engineer" }, {})
    data.loseNextReceipt()
    await expect(replica.sync()).rejects.toThrow()
    await replica.createLead("newer", { company: "Second", role: "Engineer" }, {})
    await replica.sync()
    const first = observed.mock.calls[0]?.[3]
    expect(first?.older?.changeHash).toBeTruthy()
    expect(first?.newer).toBeUndefined()
    expect(observed.mock.calls.some(call => Boolean(call[3].newer?.changeHash))).toBe(true)
  })
  it("Given a verified Rusty receipt, when the observer fails, then persist its evidence and retry the callback after restore", async () => {
    const data = await fixture()
    const observed = vi.fn<NonNullable<ReplicaTransport["receiptVerified"]>>(async () => { throw new Error("observer unavailable") })
    data.packet.transport!.receiptVerified = observed
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    await replica.createLead("durable-receipt", { company: "Example", role: "Engineer" }, {})
    await expect(replica.sync()).rejects.toThrow("observer unavailable")
    const saved = data.persisted.at(-1)!
    expect(JSON.parse(saved).pendingDelivery).toHaveLength(1)
    const secret = "test-secret-with-at-least-thirty-two-bytes"
    const sealed = await encryptReplicaValue(secret, "receipt-instance", "state", saved)
    observed.mockResolvedValue(undefined)
    const restored = await AutomationReplica.restore(await authenticateReplicaState(secret, "receipt-instance", sealed),
      data.automation, async value => { data.persisted.push(value) }, data.packet.transport)
    await restored.sync()
    expect(observed).toHaveBeenCalledTimes(2)
    expect(observed.mock.calls[1]?.[3]["durable-receipt"]?.changeHash).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.parse(data.persisted.at(-1)!).pendingDelivery ?? []).toHaveLength(0)
  })
  it.skipIf(!realRusty)("Given a lost real Rusty receipt, when a new coordinator restores sealed state, then retry keeps one authored event", async () => {
    const data = await fixture()
    data.packet.blind = { ...data.packet.blind, ...realRusty! }
    let loseReceipt = false
    data.packet.transport!.fetch = async (input, init) => {
      const response = await fetch(input, init)
      if (loseReceipt && init?.method === "PUT" && new URL(String(input)).pathname.includes("/objects/")) {
        loseReceipt = false
        throw new Error("receipt response lost")
      }
      return response
    }
    const initial = await AutomationReplica.activate(data.packet, data.automation)
    const created = await initial.createLead("real-rusty-retry", { company: "Example", role: "Engineer" }, {})
    loseReceipt = true
    await expect(initial.sync()).rejects.toThrow()
    const secret = "test-only-replica-storage-secret-with-at-least-thirty-two-bytes"
    const id = `real-retry-${crypto.randomUUID()}`
    const stub = env.AUTOMATION.getByName(id)
    await stub.saveReplicaState(secret, data.persisted.at(-1)!)
    await runInDurableObject(stub, async (_instance, ctx) => {
      const fresh = new AutomationCoordinator(ctx, env)
      const execution = Reflect.get(fresh, "instance")
      const authenticated = await Reflect.apply(Reflect.get(execution, "loadAuthenticatedReplicaState"), execution, [secret])
      const restored = await Reflect.apply(Reflect.get(execution, "restoreReplica"), execution, [authenticated, data.automation, secret]) as AutomationReplica
      await restored.sync()
      const repeated = await restored.createLead("real-rusty-retry", { company: "Example", role: "Engineer" }, {})
      expect(repeated).toEqual({ cardId: created.cardId, duplicate: true })
      expect(restored.candidates(true).filter(candidate => candidate.cardId === created.cardId)).toHaveLength(1)
    })
  })
  it("Given a signed item change, when Rusty returns an invalid receipt, then the checkpoint keeps the change pending", async () => {
    const data = await fixture();
    const replica = await AutomationReplica.activate(data.packet, data.automation);
    await replica.createLead("receipt-observation", { company: "Receipt proof", role: "Engineer" }, {});
    await replica.sync();
    expect(replica.appliedForRuntime("receipt-observation")?.changeHash).toMatch(/^[a-f0-9]{64}$/);
    const reject = await fixture();
    const upload = reject.packet.transport!.upload;
    reject.packet.transport!.upload = async (...args) => ({ ...await upload(...args), signature: "invalid" });
    const invalid = await AutomationReplica.activate(reject.packet, reject.automation);
    await invalid.createLead("invalid-receipt", { company: "Receipt proof", role: "Engineer" }, {});
    await expect(invalid.sync()).rejects.toThrow();
    const saved = JSON.parse(invalid.serialize()) as { workspaceCheckpoint: { configuration: string; bytes: string } };
    const { evaluateWorkspace } = await import("../../../src/vendor/browser-policy/tincanban_browser_policy.js");
    const result = JSON.parse(evaluateWorkspace(saved.workspaceCheckpoint.configuration, "null", saved.workspaceCheckpoint.bytes,
      '{"type":"inspect","metadataOnly":true}', Date.now())) as { mirror?: { hasPendingWrites: boolean } };
    expect(result.mirror?.hasPendingWrites).toBe(true);
  });

  it("Given caller-owned profile keys change during actor signing, when intake runs, then the captured Worker identity still signs its own transaction", async () => {
    const data = await fixture()
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    const persisted = data.persisted.length
    const original = crypto.subtle.sign.bind(crypto.subtle)
    let changed = false
    const sign = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args) => {
      const result = await original(...args)
      if (new TextDecoder().decode(args[2] as Uint8Array).includes('"actor-binding"')) {
        changed = true
        data.automation.privateKeys.devicePrivateKey = data.owner.privateKeys.devicePrivateKey
      }
      return result
    })
    try {
      await expect(replica.createLead("key-race", { company: "Example", role: "Engineer" }, {}))
        .resolves.toMatchObject({ duplicate: false })
      expect(changed).toBe(true)
      const state = JSON.parse(replica.serialize()) as { authorizations: Array<{ signed: identity.SignedEnvelope<{ kind: string; hashes: string[] }> }> }
      const authored = state.authorizations.find(record => record.signed.signerKeyId === data.automation.device.deviceId)
      expect(authored).toBeDefined()
      expect(await identity.verifyEnvelope(authored!.signed, data.automation.device.publicKey)).toBe(true)
      expect(await identity.verifyEnvelope(authored!.signed, data.owner.device.publicKey)).toBe(false)
      const committed = data.persisted.slice(persisted).map(value => JSON.parse(value)).filter(value => value.applied?.["key-race"])
      expect(committed).toHaveLength(1)
      expect(committed[0].workspaceCheckpoint?.bytes).toBeTruthy()
      expect(committed[0].applied["key-race"].changeHash).toBe(authored!.signed.payload.hashes[0])
      expect(data.uploadCount).toBe(0)
    } finally { sign.mockRestore() }
  })

  it("Given the execution grant expires during actor signing, when intake runs, then preserve durable state and emit no upload", async () => {
    const data = await fixture()
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    const before = replica.serialize()
    const persisted = data.persisted.length
    const original = crypto.subtle.sign.bind(crypto.subtle)
    const clock = vi.spyOn(Date, "now")
    const sign = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args) => {
      const result = await original(...args)
      if (new TextDecoder().decode(args[2] as Uint8Array).includes('"actor-binding"')) {
        clock.mockReturnValue(data.packet.grant.payload.automation!.expiresAt + 1)
      }
      return result
    })
    try {
      await expect(replica.createLead("expiry-race", { company: "Example", role: "Engineer" }, {})).rejects.toThrow(/expired/i)
      expect(replica.serialize()).toBe(before)
      expect(data.persisted).toHaveLength(persisted)
      expect(data.uploadCount).toBe(0)
    } finally { sign.mockRestore(); clock.mockRestore() }
  })

  it("Given an acknowledged upload, when four unchanged syncs poll it, then no historical document or proof payload is canonicalized or hashed, while grant expiry still rejects", async () => {
    const data = await fixture()
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    await replica.createLead("poll-lead", { company: "Example", role: "Engineer" }, {})
    await replica.sync()
    expect(data.uploadCount).toBe(1)

    const canonicalize = vi.spyOn(identity, "canonicalizeJson")
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      for (let index = 0; index < 4; index++) await replica.sync()
      const serializedDocument = JSON.parse(replica.serialize()).rawDocument as string
      expect(canonicalize.mock.calls.some(([value]) => JSON.stringify(value).includes(serializedDocument))).toBe(false)
      expect(digest.mock.calls.some(([, input]) => hashesWorkspaceDocument(input, serializedDocument))).toBe(false)
      expect(data.uploadCount).toBe(1)

      vi.useFakeTimers()
      vi.setSystemTime(data.packet.grant.payload.automation!.expiresAt + 1)
      await expect(replica.sync()).rejects.toThrow(/expired/i)
    } finally {
      canonicalize.mockRestore()
      digest.mockRestore()
      vi.useRealTimers()
    }
  })

  it("Given acknowledged durable state restored into a fresh replica, when its first sync is unchanged, then it does not hash historical snapshot payload", async () => {
    const data = await fixture()
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    await replica.createLead("reopen-lead", { company: "Example", role: "Engineer" }, {})
    await replica.sync()
    const restored = await AutomationReplica.restore(await authenticatedFixture(replica.serialize()), data.automation, async () => {}, data.packet.transport)
    const serializedDocument = JSON.parse(restored.serialize()).rawDocument as string
    const canonicalize = vi.spyOn(identity, "canonicalizeJson")
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      await restored.sync()
      expect(canonicalize.mock.calls.some(([value]) => JSON.stringify(value).includes(serializedDocument))).toBe(false)
      expect(digest.mock.calls.some(([, input]) => hashesWorkspaceDocument(input, serializedDocument))).toBe(false)
      expect(data.uploadCount).toBe(1)
    } finally { canonicalize.mockRestore(); digest.mockRestore() }
  })

  it("Given encrypted upload reached storage but its response was lost, when replica restarts, then pending bytes and request ID are retried exactly", async () => {
    const data = await fixture()
    const first = await AutomationReplica.activate(data.packet, data.automation)
    await first.createLead("retry-lead", { company: "Example", role: "Engineer" }, {})
    data.loseNextReceipt()
    await expect(first.sync()).rejects.toThrow("durable receipt response lost")
    expect(data.uploads).toHaveLength(1)
    const firstUpload = data.uploads[0]
    const secret = "test-secret-with-at-least-thirty-two-bytes"
    const sealed = await encryptReplicaValue(secret, "retry-instance", "state", data.persisted.at(-1)!)
    await expect(authenticateReplicaState(secret, "other-instance", sealed)).rejects.toThrow()
    const [nonce, ciphertext] = sealed.split(".")
    const modified = `${nonce}.${ciphertext![0] === "A" ? "B" : "A"}${ciphertext!.slice(1)}`
    await expect(authenticateReplicaState(secret, "retry-instance", modified)).rejects.toThrow()
    const restored = await AutomationReplica.restore(await authenticateReplicaState(secret, "retry-instance", sealed),
      data.automation, async value => { data.persisted.push(value) }, data.packet.transport)

    await restored.sync()

    expect(data.uploads.slice(1)).toEqual([firstUpload])
    await restored.sync()
    expect(data.uploads.slice(1)).toEqual([firstUpload])
  })

  it("Given an older encrypted upload is pending when local content changes, when sync retries, then the pending bytes finish before new content uploads", async () => {
    const data = await fixture()
    const replica = await AutomationReplica.activate(data.packet, data.automation)
    await replica.createLead("first-pending", { company: "Example", role: "Engineer" }, {})
    data.loseNextReceipt()
    await expect(replica.sync()).rejects.toThrow("durable receipt response lost")
    expect(data.uploads).toHaveLength(1)
    const firstUpload = data.uploads[0]!
    const uploadCalls: Array<{ object: BlindObject; requestId?: string }> = []
    const originalUpload = data.packet.transport!.upload
    const transport: ReplicaTransport = { ...data.packet.transport!, upload: async (access, object, requestId) => {
      uploadCalls.push({ object: structuredClone(object), requestId })
      return originalUpload(access, object, requestId)
    } }
    transport.fetch = async (input, init) => {
      const url = new URL(String(input)), objectId = url.pathname.match(/\/objects\/([^/]+)$/)?.[1]
      if (init?.method === "PUT" && objectId) return Response.json(await transport.upload(data.packet.blind,
        JSON.parse(String(init.body)), new Headers(init.headers).get("X-Rusty-Request-Id") ?? undefined,
        Number(url.searchParams.get("observedSequence") ?? 0)))
      if (objectId) return Response.json(await transport.download(data.packet.blind, objectId))
      return Response.json(await transport.inventory(data.packet.blind, Number(url.searchParams.get("after") ?? 0)))
    }
    const restarted = await AutomationReplica.restore(await authenticatedFixture(data.persisted.at(-1)!), data.automation, async value => { data.persisted.push(value) }, transport)
    await restarted.createLead("new-after-pending", { company: "Example GmbH", role: "Engineer" }, {})

    await restarted.sync()
    expect(uploadCalls[0]).toEqual(firstUpload)
    await restarted.sync()

    expect(uploadCalls).toHaveLength(2)
    expect(uploadCalls[1]?.object).not.toEqual(firstUpload.object)
    expect(uploadCalls[1]?.requestId).not.toBe(firstUpload.requestId)
  })
})
