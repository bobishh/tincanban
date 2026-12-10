import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import worker, { type WorkerEnv } from "../src/index";
import { receiptAi } from "./receiptFixture";
import * as Automerge from "@automerge/automerge/slim";
import automergeWasm from "@automerge/automerge/automerge.wasm";
import { initSync, WasmTincanbanAdmission } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
import { canonicalizeJson, createLocalRootIdentityAuthorityView, emptyIdentityProfileState, profileFromIdentitySeedForDevice, signEnvelope } from "../../../vendor/meta-mesh/packages/mesh-identity/src/index";
import { createWorkspaceDoc } from "../../../src/test/boardFixture";
import { createAutomationWorkspaceGrant } from "../../../src/domain/proofs";
import { executeCommand as executeCommandWithoutSigningContext } from "../../../src/domain/commands";
import { rustyHash as blindHash, rustyObjectId as blindObjectId, canonicalRustyJson as canonicalBlindJson,
  type RustyStorageReceipt as BlindReceipt, decodeBlindBytes, decryptBlindObject, encodeBlindBytes,
  encryptBlindObject, uploadRustyObject as uploadBlindObject } from "@meta-uber/mesh-replication/rusty-replica";
import { AutomationReplica, type AutomationActivationPacket, type ReplicaTransport } from "../src/replica";
import { automationTypes, parseAutomationDefinition } from "../../../src/domain/automationContract";
import { automationEntityId } from "../../../src/domain/automationLifecycle";
import { isItem, type WorkspaceDocumentV2 } from "../../../src/domain/model";
import { planApplicationMove } from "../src/applicationMove";
import type { ApplicationBindingProof } from "../../../src/domain/applicationBinding";
import { createAutomationMembershipGrant, createStandingAutomationWorkspaceGrant } from "../../../src/product-replica/automationGrant";
import { createPeerAdvertisement,
  createWorkspaceDeviceRevocation, createWorkspaceOwnershipTransfer } from "../../../vendor/meta-mesh/packages/mesh-workspace/src/index";
import { applicationBindingEventHash, hashApplicationBindingDecision } from "../src/applicationBindingEvidence";
import { readApplicationBindingAudit, readApplicationBindingHistory } from "../src/applicationBindingStore";
import { CLEF_MODEL, APPLICATION_EVENT_POLICY_VERSION } from "../src/clef";
import type { AutomationEvent } from "../src/pipeline";
import { automationBodyHash } from "../../../src/domain/automationProtocol";
import { createApplicationReviewRequest, type ApplicationReviewRequestInput } from "../../../src/domain/applicationReviewProtocol";
import { createAutomationInstanceRequest, type AutomationInstanceAction } from "../../../src/domain/automationInstanceProtocol";
import { verifyAutomationInstanceIdentity } from "../../../src/domain/automationInstanceIdentity";
import { rotateReplicaContentKeys } from "../../../src/domain/replicaContentKeys";
import { createApplicationBinding, type ApplicationBindingInput } from "../../../src/domain/applicationBinding";
import { resolveSigningContext } from "../../../src/domain/signingContext";
import { parseApplicationReviewMailbox, parseApplicationReviewResponse } from "../../../src/domain/applicationReviewData";
import { verifyAutomationObservation } from "../../../src/domain/automationProtocol";
import type { AttachmentLocator } from "../../../src/product-replica";
import { ExecutionCoordinator } from "../src/executionCoordinator";
import { renderMarkdown } from "../../../src/ui/markdown";
import { runReplicaHostContractVectors, type ReplicaHostContractVector, type ReplicaHostPending,
  type ReplicaHostVectorObservation } from "../../../src/sync/replicaHostContractVectors.testSupport";

async function recoverFixtureAdmission(state: { workspaceId: string; authority: { currentOwner: { personId: string } } },
  profile: Awaited<ReturnType<typeof profileFromIdentitySeedForDevice>>, transport?: ReplicaTransport) {
  return AutomationReplica.recoverAutomationAdmissionCheckpoint(JSON.stringify(state), profile, async () => {}, async () => {},
    { workspaceId: state.workspaceId, personId: state.authority.currentOwner.personId }, transport);
}

/** Domain test seams use the local adapter; production requests execute in Reflux. */
function executionFixture(instance: object): ExecutionCoordinator {
  const execution = Reflect.get(instance, "instance");
  if (!execution || typeof execution !== "object") throw new Error("Durable Object has no shared execution coordinator");
  return execution as ExecutionCoordinator;
}
function setExecutionFixture(instance: object, key: PropertyKey, value: unknown): void {
  const execution = executionFixture(instance);
  Reflect.set(instance, key, value);
  Reflect.set(execution, key, value);
}
function loadedExecutionReplica(instance: object): { replica?: object } | undefined {
  const execution = executionFixture(instance);
  return Reflect.get(execution, "loadedReplica") as { replica?: object } | undefined;
}


async function executeCommand(...args: Parameters<typeof executeCommandWithoutSigningContext>) {
  const [doc, command, profile, actorId, authorityGrantHash] = args;
  const authorityRevision = `runtime-fixture:${profile.identity.personId}:${profile.device.deviceId}`;
  return executeCommandWithoutSigningContext(doc, command, profile, actorId, authorityGrantHash,
    (purpose, binding) => resolveSigningContext({ profile, certificates: [profile.certificate], purpose, binding,
      authorityRevision, current: async () => ({ personId: profile.identity.personId, deviceId: profile.device.deviceId,
        authorityRevision }) }));
}

await Automerge.initializeWasm(automergeWasm as unknown as Uint8Array);

async function bindingFixture(integrationId = "legacy-routing-id") {
  const data = await typedFixture(undefined, true, 2);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const created = await replica.createLead("binding-original", { company: "Upvest", role: "Display label",
    source: { origin: "website" } }, {}, data.packet.bindings.columns.applied);
  const sourceRecordId = replica.candidates().find(candidate => candidate.cardId === created.cardId)!.sources![0]!.recordId;
  const event = { origin: "https://automation.example.test", integrationId, eventId: "A".repeat(43),
    eventHash: "B".repeat(43), decisionHash: "C".repeat(43) };
  const scope = await replica.bindingScopeForRuntime(event.origin, created.cardId, sourceRecordId);
  const payload = { kind: "automation-application-binding" as const, version: 1 as const, bindingId: crypto.randomUUID(),
    previousBindingId: null, ...scope, ...event, personId: data.owner.identity.personId, deviceId: data.owner.device.deviceId,
    issuedAt: Date.now() };
  const signedPayload = { ...payload };
  Reflect.deleteProperty(signedPayload, "ownerPersonId");
  const proof: ApplicationBindingProof = { publicKey: data.owner.identity.publicKey, certificates: [data.owner.certificate],
    signed: await signEnvelope(data.owner.privateKeys.devicePrivateKey, signedPayload, data.owner.device.deviceId) };
  return { data, replica, event, proof, cardId: created.cardId };
}

const reviewOrigin = "https://automation.example.test";
const reviewStorageSecret = "test-only-application-review-storage-secret-at-least-thirty-two-bytes";

async function signedReviewRequest(profile: Awaited<ReturnType<typeof fixture>>["owner"],
  action: ApplicationReviewRequestInput["action"], body: Record<string, unknown>, integrationId: string | null = null,
  origin = reviewOrigin) {
  const workspaceId = String(body.workspaceId);
  const definitionId = String(body.definitionId);
  const bodyHash = await automationBodyHash(body);
  const context = await resolveSigningContext({ profile, certificates: [], purpose: "automation-application-review-request",
    authorityRevision: "runtime-review-test", binding: { action, origin, workspaceId, definitionId, bodyHash,
      ...(integrationId ? { integrationId } : {}) },
    current: async () => ({ personId: profile.identity.personId, deviceId: profile.device.deviceId,
      authorityRevision: "runtime-review-test" }) });
  return createApplicationReviewRequest(context, { action, origin, workspaceId, definitionId, integrationId, bodyHash });
}

async function signedInstanceRequest(profile: Awaited<ReturnType<typeof fixture>>["owner"], action: AutomationInstanceAction,
  body: Record<string, unknown>, integrationId: string | null = null, origin = reviewOrigin) {
  const workspaceId = String(body.workspaceId);
  const definitionId = String(body.definitionId);
  const executorPersonId = String(body.executorPersonId);
  const bodyHash = await automationBodyHash(body);
  const binding = { action, origin, workspaceId, definitionId, executorPersonId, bodyHash,
    ...(integrationId === null ? {} : { integrationId }) };
  const context = await resolveSigningContext({ profile, certificates: [], purpose: "automation-instance-request",
    authorityRevision: "runtime-instance-test", binding, current: async () => ({ personId: profile.identity.personId,
      deviceId: profile.device.deviceId, authorityRevision: "runtime-instance-test" }) });
  return createAutomationInstanceRequest(context, { action, origin, workspaceId, definitionId, integrationId,
    executorPersonId, bodyHash });
}

async function signedRustyWriterPolicyReceipt(blind: AutomationActivationPacket["blind"], personId: string) {
  const signer = await receiptSigner();
  const payload = { kind: "rusty-scope-policy-receipt" as const, version: 1 as const, serviceId: signer.serviceId,
    scopeId: blind.scopeId, personId, revision: blind.policyRevision, revoked: false,
    challengeId: `rotation-${crypto.randomUUID()}`, authorizationHash: "A".repeat(43) };
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signer.pair.privateKey,
    new TextEncoder().encode(`RUSTY/2/${payload.kind}\0${canonicalBlindJson(payload)}`)));
  return { payload, signerKeyId: signer.serviceId, signature: encodeBlindBytes(signature) };
}

async function postApplicationReview(action: ApplicationReviewRequestInput["action"], requestProof: unknown,
  body: Record<string, unknown>, testEnv: WorkerEnv) {
  return worker.fetch(new Request(`${reviewOrigin}/v2/application-review/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewRequest: requestProof, body }),
  }), testEnv);
}

async function postAutomationInstance(action: AutomationInstanceAction, instanceRequest: unknown,
  body: Record<string, unknown>, testEnv: WorkerEnv) {
  return worker.fetch(new Request(`${reviewOrigin}/v2/automation-instances/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ instanceRequest, body }),
  }), testEnv);
}

function capturedRuntimeTransport(): ReplicaTransport {
  return {
    inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("No remote download expected in this isolated runtime case"); },
    upload: (access, object, requestId) => signedReceipt(access, object, requestId),
  };
}

it("Given an owner-selected publication host, when automation delivers after restart, then use that board host instead of its private storage server", async () => {
  const data = await typedFixture();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const selected = await executeCommand(document, { kind: "setBoardPublicationOrigin", boardId: data.packet.bindings.boardId,
    origin: "https://publication.example" }, data.owner);
  if (!selected.ok) throw new Error(selected.error.message);
  const initial = await ownerSnapshot(selected.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(selected.value.newDoc);
  const publicDelivery = vi.fn(async (_input: { origin: string }) => ({ revision: 2, hash: "A".repeat(43) }));
  const transport: ReplicaTransport = { ...capturedRuntimeTransport(), publicDelivery };
  let saved = "";
  const replica = await AutomationReplica.activate({ ...data.packet, initial, transport, persist: async next => { saved = next; } }, data.automation);
  await replica.createLead("publication-host", { company: "Acme", role: "Engineer" }, {});
  await replica.sync();
  expect(publicDelivery).toHaveBeenCalledWith(expect.objectContaining({ origin: "https://publication.example", boardId: data.packet.bindings.boardId }));
  const restored = await AutomationReplica.restore(saved, data.automation, async next => { saved = next; }, transport);
  await restored.sync();
  expect(publicDelivery.mock.calls.every(([input]) => input.origin === "https://publication.example")).toBe(true);
});

it("Given saved automation work and unavailable public delivery, when the Worker restarts, then retry publication without repeating the card action", async () => {
  const data = await typedFixture();
  let saved = "";
  const publicDelivery = vi.fn(async () => { throw new Error("Public delivery temporarily unavailable"); });
  const transport: ReplicaTransport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("No download expected"); },
    upload: async (access, object, requestId) => signedReceipt(access, object, requestId), publicDelivery };
  const replica = await AutomationReplica.activate({ ...data.packet, transport, persist: async next => { saved = next; } }, data.automation);
  await replica.createLead("public-retry", { company: "Acme", role: "Engineer" }, {});
  await replica.sync();
  expect(JSON.parse(saved).publicDelivery).toMatchObject({ pending: true, error: "Public delivery temporarily unavailable" });
  const delivered = vi.fn(async () => ({ revision: 2, hash: "A".repeat(43) }));
  const restored = await AutomationReplica.restore(saved, data.automation, async next => { saved = next; }, { ...transport, publicDelivery: delivered });
  await restored.sync();
  expect(delivered).toHaveBeenCalledTimes(1);
  expect(JSON.parse(saved).publicDelivery).toMatchObject({ pending: false });
  expect((await restored.createLead("public-retry", { company: "Acme", role: "Engineer" }, {})).duplicate).toBe(true);
})

it("Given a live Worker with a pending signed action, When its Owner refreshes confirmed Rusty access over HTTP, Then preserve exact queue and grant and return nonce-bound storage evidence", async () => {
  const integrationId = `refresh-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = await typedFixture(undefined, true, 2);
  const transport: ReplicaTransport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("No maintenance download expected"); },
    upload: async () => { throw new Error("Upload accepted but reply lost"); } };
  data.packet.transport = transport;
  const original = await AutomationReplica.activate(data.packet, data.automation);
  await original.createLead("retained-before-access-refresh", { company: "Acme", role: "Engineer", source: { origin: "website" } }, {});
  await expect(original.sync()).rejects.toThrow("reply lost");
  const serialized = original.serialize();
  const before = JSON.parse(serialized);
  expect(before.pending).toBeDefined();
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = testEnv.AUTOMATION.getByName(integrationId);
  await stub.saveReplicaState(reviewStorageSecret, serialized);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation,
      inspector: await AutomationReplica.inspectForManagement((await executionFixture(instance).loadReplicaState(reviewStorageSecret))!,
        data.automation, next => executionFixture(instance).saveReplicaState(reviewStorageSecret, next), transport) }));
  });
  const signer = await receiptSigner();
  const policy = { kind: "rusty-scope-policy-receipt" as const, version: 1 as const, serviceId: signer.serviceId,
    scopeId: before.blind.scopeId, personId: data.owner.identity.personId, revision: 2, revoked: false,
    challengeId: "policy-confirmed", authorizationHash: "A".repeat(43) };
  const receipt = { payload: policy, signerKeyId: signer.serviceId, signature: encodeBlindBytes(new Uint8Array(
    await crypto.subtle.sign("Ed25519", signer.pair.privateKey,
      new TextEncoder().encode(`RUSTY/2/${policy.kind}\0${canonicalBlindJson(policy)}`)))) };
  const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", executorPersonId: data.automation.identity.personId,
    integrationId, storage: { origin: before.blind.origin, scopeId: before.blind.scopeId, keyEpoch: before.blind.keyEpoch,
      servicePublicKey: before.blind.servicePublicKey }, receipt };
  const invalid = { ...body, receipt: { ...receipt, payload: { ...policy, revision: 99 } } };
  const denied = await postAutomationInstance("refresh-access", await signedInstanceRequest(data.owner, "refresh-access", invalid, integrationId), invalid, testEnv);
  expect(denied.status).toBe(422);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(serialized);
  const proof = await signedInstanceRequest(data.owner, "refresh-access", body, integrationId);
  const response = await postAutomationInstance("refresh-access", proof, body, testEnv);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  const publicProof = await response.json();
  const observed = await verifyAutomationInstanceIdentity(publicProof, { origin: reviewOrigin, workspaceId: body.workspaceId,
    definitionId: body.definitionId, integrationId, executorPersonId: body.executorPersonId, requestNonce: proof.signed.payload.nonce });
  expect(observed.description.storage).toEqual({ ...body.storage, policyRevision: 2 });
  expect(JSON.stringify(publicProof)).not.toContain("contentKey");
  const after = JSON.parse((await stub.loadReplicaState(reviewStorageSecret))!);
  expect(after.pending).toEqual(before.pending);
  expect(after.applied).toEqual(before.applied);
  expect(after.grant).toEqual(before.grant);
  expect(after.definition).toEqual(before.definition);
  expect(after.rawDocument).toBe(before.rawDocument);
  expect(after.blind).toEqual({ ...before.blind, policyRevision: 2 });
  const repeated = await postAutomationInstance("refresh-access", proof, body, testEnv);
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toEqual(publicProof);
  expect(JSON.parse((await stub.loadReplicaState(reviewStorageSecret))!).pending).toEqual(before.pending);
  const upload = vi.fn(async (access, object, requestId) => signedReceipt(access, object, requestId));
  const resumed = await AutomationReplica.restore((await stub.loadReplicaState(reviewStorageSecret))!, data.automation,
    next => stub.saveReplicaState(reviewStorageSecret, next), { ...transport, upload });
  await resumed.sync();
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload.mock.calls[0]![0].policyRevision).toBe(2);
  expect(upload.mock.calls[0]![1]).toEqual(before.pending.object);
  expect(upload.mock.calls[0]![2]).toBe(before.pending.requestId);
  expect((await resumed.createLead("retained-before-access-refresh", { company: "Acme", role: "Engineer" }, {})).duplicate).toBe(true);
  await runInDurableObject(stub, async (_instance, ctx) => { await ctx.storage.deleteAlarm(); });
}, 20_000);

it.each([false, true])("Given an existing executor with legacy=%s, When Owner confirms its new approval over HTTP, Then preserve routing and atomically update the same instance", async legacy => {
  const integrationId = `managed-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = legacy ? await fixture() : await typedFixture();
  type Upload = { object: BlindObject; requestId: string | undefined; observedSequence: number | undefined };
  const beforeRenewal: Upload[] = [];
  data.packet.transport = { ...capturedRuntimeTransport(), upload: async (_access, object, requestId, observedSequence) => {
    beforeRenewal.push({ object, requestId, observedSequence });
    throw new Error("Approval fixture receipt lost");
  } };
  const oldReplica = await AutomationReplica.activate(data.packet, data.automation);
  const queued = await oldReplica.createLead("queued-before-renewal", { company: "Queued lead", role: "Engineer" }, {});
  await expect(oldReplica.sync()).rejects.toThrow("Approval fixture receipt lost");
  expect(beforeRenewal).toHaveLength(1);
  const unsent = await oldReplica.createLead("saved-before-renewal", { company: "Saved lead", role: "Designer" }, {});
  const initial = oldReplica.serialize();
  const oldExpiry = data.packet.grant.payload.automation!.expiresAt;
  const grant = await createAutomationWorkspaceGrant(data.owner, data.packet.workspaceId, data.automation.identity.personId,
    { ...data.packet.grant.payload.automation!, version: 2, expiresAt: oldExpiry + 120_000 });
  const definitionPayload = parseAutomationDefinition({ kind: "automation-definition", version: 1, id: "typed-intake",
    name: "Job intake", type: "job-intake", typeVersion: 2, parameters: { sources: ["website", "email"] },
    permissions: automationTypes.find(type => type.version === 2)!.permissions,
    scope: { workspaceId: data.packet.workspaceId, boardId: data.packet.bindings.boardId, grantId: grant.payload.grantId } });
  const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, definitionPayload, data.owner.device.deviceId);
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const configured = await executeCommand(document, legacy ? { kind: "createAutomation", definition: definitionPayload,
    approval: JSON.stringify({ definition, grant }), executor: { origin: reviewOrigin, personId: data.automation.identity.personId } }
    : { kind: "configureAutomation", definition: definitionPayload, approval: JSON.stringify({ definition, grant }) }, data.owner);
  if (!configured.ok) throw new Error(configured.error.message);
  const packet = { ...data.packet, version: 2, definition, grant,
    initial: await ownerSnapshot(configured.value.newDoc, data.owner, data.packet) };
  Reflect.deleteProperty(packet, "persist");
  Reflect.deleteProperty(packet, "transport");
  Automerge.free(document); Automerge.free(configured.value.newDoc);
  const testEnv = { ...reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings), AUTOMATION_OWNER_IDS: "" };
  const routing = JSON.parse(testEnv.INTEGRATIONS_JSON)[0];
  let syncCalls = 0;
  const renewedUploads: Upload[] = [];
  const deliveredEvents = new Set<string>();
  const transport: ReplicaTransport = { inventory: async (_access, after) => { syncCalls++; return { objects: [], cursor: after, hasMore: false }; },
    download: async () => { throw new Error("No management download expected"); },
    upload: async (access, object, requestId, observedSequence) => {
      renewedUploads.push({ object, requestId, observedSequence });
      return signedReceipt(access, object, requestId);
    }, receiptVerified: async (_receipt, _object, _requestId, events) => {
      for (const id of Object.keys(events)) deliveredEvents.add(id);
    } };
  const stub = testEnv.AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "__tincanban_test_replica_transport__", transport);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation,
      inspector: await AutomationReplica.inspectForManagement(await executionFixture(instance).loadReplicaState(reviewStorageSecret) ?? initial,
        data.automation, value => executionFixture(instance).saveReplicaState(reviewStorageSecret, value), transport) }));
    ctx.storage.sql.exec("INSERT INTO automation_registration (singleton, owner_id, workspace_id, integration_id, routing) VALUES (1, ?, ?, ?, ?)",
      "obsolete-registration-owner", data.packet.workspaceId, integrationId, JSON.stringify(routing));
  });
  vi.useFakeTimers(); vi.setSystemTime(oldExpiry + 1);
  try {
    const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", executorPersonId: data.automation.identity.personId,
      integrationId, packet, adoptLegacy: legacy };
    if (legacy) {
      const unconfirmed = { ...body, adoptLegacy: false };
      const denied = await postAutomationInstance("activate", await signedInstanceRequest(data.owner, "activate", unconfirmed, integrationId), unconfirmed, testEnv);
      expect(denied.status).toBe(422);
      await runInDurableObject(stub, async instance => {
        const state = JSON.parse(await instance.loadReplicaState(reviewStorageSecret) ?? initial);
        expect(state.grant.payload).toEqual(data.packet.grant.payload);
        expect(state.applied).toEqual(JSON.parse(initial).applied);
      });
    }
    const proof = await signedInstanceRequest(data.owner, "activate", body, integrationId);
    const response = await postAutomationInstance("activate", proof, body, testEnv);
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    expect(await response.json()).toEqual({ status: "active", synced: true });
    expect(renewedUploads[0]).toEqual(beforeRenewal[0]);
    expect(renewedUploads.filter(upload => upload.requestId === beforeRenewal[0]!.requestId)).toHaveLength(1);
    expect(deliveredEvents.has("saved-before-renewal")).toBe(true);
    await runInDurableObject(stub, async (instance, ctx) => {
      const stored = JSON.parse((await instance.loadReplicaState(reviewStorageSecret))!);
      expect(stored.definition.payload.id).toBe("typed-intake");
      expect(stored.grant.payload.grantId).toBe(grant.payload.grantId);
      const saved = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument));
      try {
        expect(saved.entities[queued.cardId]).toBeDefined();
        expect(saved.entities[unsent.cardId]).toBeDefined();
      } finally { Automerge.free(saved); }
      expect(await instance.getRegisteredIntegration()).toMatchObject({ id: integrationId, emailAddress: routing.emailAddress,
        allowedForwarders: routing.allowedForwarders, scope: { expiresAt: new Date(grant.payload.automation!.expiresAt).toISOString() } });
      expect(ctx.storage.sql.exec<{ owner_id: string }>("SELECT owner_id FROM automation_registration WHERE singleton = 1").one().owner_id)
        .toBe(data.owner.identity.personId);
      await ctx.storage.deleteAlarm();
    });
    expect((await postAutomationInstance("activate", proof, body, testEnv)).status).toBe(200);
    expect(syncCalls).toBeGreaterThan(0);
  } finally { vi.useRealTimers(); }
}, 20_000);

it("Given retained unbound mail on a legacy route, When the owner retries it, Then enqueue once and reject bound events", async () => {
  const integrationId = `legacy-${crypto.randomUUID().replace(/-/g, "")}`;
  const { data, replica, proof: templateProof } = await bindingFixture(integrationId);
  const baseEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const privateAddress = `jobs-${crypto.randomUUID().replace(/-/g, "")}@inbox.example.test`;
  const testEnv = { ...baseEnv, EMAIL_ROUTES_JSON: JSON.stringify([{ id: integrationId, address: privateAddress,
    mailbox: "owner@example.test" }]) } as WorkerEnv;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => replica);
  });

  const decisionEvidence = { event: "rejection" as const,
    distributions: { application_event: { type: "choice" as const, choice: "rejected" as const, confidence: 1,
      probabilities: Object.fromEntries(["applied", "new_opportunity", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"]
        .map(label => [label, label === "rejected" ? 1 : 0])) } }, model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION };
  const { decision, decisionHash } = await hashApplicationBindingDecision(decisionEvidence);
  async function retainEmail(subject: string) {
    const mime = `From: hiring@example.test\r\nTo: owner@example.test\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <${crypto.randomUUID()}@example.test>\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\nRetained application message.`;
    const messageId = mime.match(/Message-ID: ([^\r\n]+)/i)![1]!;
    const eventId = await blindHash(new TextEncoder().encode(`${integrationId}:email:${messageId}`));
    await worker.email({ from: "forwarder@anywhere.test", to: privateAddress, rawSize: new TextEncoder().encode(mime).byteLength,
      raw: new Response(mime).body!, setReject: (reason: string) => { throw new Error(reason); } } as ForwardableEmailMessage, testEnv);
    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", testEnv);
      setExecutionFixture(instance, "refreshReplica", async () => replica);
      ctx.storage.sql.exec("UPDATE events SET status = 'review', result = ? WHERE event_id = ?",
        JSON.stringify({ status: "review", reason: "Owner review required", decision }), eventId);
    });
    return eventId;
  }

  const unboundEventId = await retainEmail("Unbound retained application");
  const boundEventId = await retainEmail("Already bound application");
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => replica);
    const row = ctx.storage.sql.exec<{ event_id: string; source_id: string; body_hash: string; payload: string }>(
      "SELECT * FROM events WHERE event_id = ?", boundEventId).one();
    const [nonce, ciphertext] = row.payload.split(".");
    const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`TIN/event-key/v1/${reviewStorageSecret}`));
    const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const event = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM",
      iv: decodeBlindBytes(nonce!), additionalData: new TextEncoder().encode(`TIN/event-payload/v1/${boundEventId}`) }, key,
    decodeBlindBytes(ciphertext!)))) as Extract<AutomationEvent, { source: "email" }>;
    const eventHash = await applicationBindingEventHash(integrationId, data.packet.workspaceId,
      { eventId: boundEventId, sourceId: row.source_id, bodyHash: row.body_hash }, event);
    const signedPayload = { ...templateProof.signed.payload, eventId: boundEventId, eventHash, decisionHash, issuedAt: Date.now() };
    const bindingProof: ApplicationBindingProof = { ...templateProof, signed: await signEnvelope(
      data.owner.privateKeys.devicePrivateKey, signedPayload, data.owner.device.deviceId) };
    await expect(instance.bindEmailApplication(bindingProof, reviewOrigin)).resolves.toMatchObject({ duplicate: false });
  });

  const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId, eventId: unboundEventId };
  const requestProof = await signedReviewRequest(data.owner, "retry-unbound", body, integrationId);
  const firstResponse = await postApplicationReview("retry-unbound", requestProof, body, testEnv);
  expect(firstResponse.status).toBe(200);
  const firstResult = await firstResponse.json();
  expect(firstResult).toMatchObject({ eventId: unboundEventId, status: "pending", duplicate: false });
  const replay = await postApplicationReview("retry-unbound", requestProof, body, testEnv);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(firstResult);

  const changedBody = { ...body, eventId: boundEventId };
  expect((await postApplicationReview("retry-unbound", requestProof, changedBody, testEnv)).status).toBe(401);
  expect((await postApplicationReview("review", requestProof, body, testEnv)).status).toBe(401);
  const boundRequest = await signedReviewRequest(data.owner, "retry-unbound", changedBody, integrationId);
  expect((await postApplicationReview("retry-unbound", boundRequest, changedBody, testEnv)).status).not.toBe(200);
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => replica);
    // Durable Objects may begin the queued alarm before this final read. Both states
    // mean the signed retry was enqueued exactly once and not lost.
    expect(["pending", "processing"]).toContain((await instance.getEvent(unboundEventId))?.status);
    expect((await instance.getEvent(boundEventId))?.status).toBe("review");
    await ctx.storage.deleteAlarm();
  });
});

function reviewEnvironment(integrationId: string, workspaceId: string, bindings: AutomationActivationPacket["bindings"]): WorkerEnv {
  return { ...env, EVENT_STORAGE_SECRET: reviewStorageSecret, IDENTITY_STORAGE_SECRET: "test-only-review-identity-secret-with-at-least-thirty-two-bytes", AI: receiptAi, PUBLIC_ORIGIN: reviewOrigin,
    INTEGRATIONS_JSON: JSON.stringify([{ id: integrationId, workspaceId,
      scope: { version: 1, ...bindings, expiresAt: "2099-01-01T00:00:00.000Z" },
      emailAddress: `${integrationId}@example.test`, allowedForwarders: ["owner@example.test"] }]) } as WorkerEnv;
}

it("Given a current owner and configured legacy route, When requesting discovery, Then report the typed definition separately from its integration ID", async () => {
  const integrationId = `legacy-${crypto.randomUUID().replace(/-/g, "")}`;
  const { data, replica } = await bindingFixture(integrationId);
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = (env as WorkerEnv).AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => replica);
  });
  const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake" };
  const requestProof = await signedReviewRequest(data.owner, "discover", body);
  const response = await postApplicationReview("discover", requestProof, body, testEnv);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ origin: reviewOrigin, workspaceId: data.packet.workspaceId,
    definitionId: "typed-intake", integrations: [{ integrationId, personId: data.automation.identity.personId }] });
  const wrongOriginProof = await signedReviewRequest(data.owner, "discover", body, null, "https://other.example.test");
  expect((await postApplicationReview("discover", wrongOriginProof, body, testEnv)).status).toBe(401);
  const wrongWorkspace = { ...body, workspaceId: "another-workspace" };
  const wrongWorkspaceProof = await signedReviewRequest(data.owner, "discover", wrongWorkspace);
  expect((await postApplicationReview("discover", wrongWorkspaceProof, wrongWorkspace, testEnv)).status).not.toBe(200);
  const otherOwnerRequest = await signedReviewRequest(data.automation, "discover", body);
  const denied = await postApplicationReview("discover", otherOwnerRequest, body, testEnv);
  expect(denied.status).toBe(403);
});

it("Given an expired typed instance behind a legacy route, When its Owner discovers and reads identity, Then return a signed scoped description without provisioning or upload", async () => {
  const integrationId = `legacy-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const priorSerialized = replica.serialize();
  const priorExpiry = data.packet.grant.payload.automation!.expiresAt;
  const persist = vi.fn<(serialized: string) => Promise<void>>(async () => {});
  let revokedObject: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const inventory = vi.fn(async (_access: unknown, after: number) => revokedObject && after < 1
    ? { objects: [{ objectId: await blindObjectId(revokedObject), sequence: 1 }], cursor: 1, hasMore: false }
    : { objects: [], cursor: after, hasMore: false });
  const download = vi.fn(async () => {
    if (!revokedObject) throw new Error("Unexpected download before revocation publication");
    return revokedObject;
  });
  const upload = vi.fn(async () => { throw new Error("Management reads must not upload"); });
  const inspector = await AutomationReplica.inspectForManagement(priorSerialized, data.automation, persist,
    { inventory, download, upload } as unknown as ReplicaTransport);
  const baseEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const testEnv = { ...baseEnv, AUTOMATION_OWNER_IDS: "" } as WorkerEnv;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation, inspector }));
    setExecutionFixture(instance, "provisionIdentity", vi.fn(async () => { throw new Error("Management discovery must not create identity"); }));
  });

  vi.useFakeTimers();
  vi.setSystemTime(priorExpiry + 1);
  try {
    await expect(AutomationReplica.restore(priorSerialized, data.automation, async () => {})).rejects.toThrow(/expired/i);
    const capabilityResponse = await worker.fetch(new Request(`${reviewOrigin}/v2/capabilities`), testEnv);
    expect(capabilityResponse.status).toBe(200);
    expect(await capabilityResponse.json()).toMatchObject({ instanceManagement: {
      version: 1, actions: expect.arrayContaining(["discover", "identity", "activate"]),
    } });

    const executorPersonId = data.automation.identity.personId;
    const discoveryBody = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", executorPersonId };
    const discoveryRequest = await signedInstanceRequest(data.owner, "discover", discoveryBody);
    const discoveryResponse = await postAutomationInstance("discover", discoveryRequest, discoveryBody, testEnv);
    expect(discoveryResponse.status).toBe(200);
    expect(await discoveryResponse.json()).toMatchObject({ origin: reviewOrigin, ...discoveryBody,
      integrations: [{ integrationId }] });

    const identityBody = { ...discoveryBody, integrationId };
    const identityRequest = await signedInstanceRequest(data.owner, "identity", identityBody, integrationId);
    const identityResponse = await postAutomationInstance("identity", identityRequest, identityBody, testEnv);
    expect(identityResponse.status).toBe(200);
    const identityProof = await identityResponse.json();
    const exactReplay = await postAutomationInstance("identity", identityRequest, identityBody, testEnv);
    expect(exactReplay.status).toBe(200);
    expect(await exactReplay.json()).toEqual(identityProof);
    const strangerRequest = await signedInstanceRequest(data.automation, "discover", discoveryBody);
    const strangerDiscovery = await postAutomationInstance("discover", strangerRequest, discoveryBody, testEnv);
    expect(strangerDiscovery.status).toBe(200);
    expect(await strangerDiscovery.json()).toMatchObject({ integrations: [] });
    const unknownBody = { ...discoveryBody, definitionId: "unknown-definition" };
    const unknownRouteId = testEnv.AUTOMATION.getByName(unknownBody.definitionId);
    const provisionUnknown = vi.fn(async () => { throw new Error("Read-only discovery must not provision an executor"); });
    await runInDurableObject(unknownRouteId, instance => { setExecutionFixture(instance, "provisionIdentity", provisionUnknown); });
    const unknownRequest = await signedInstanceRequest(data.owner, "discover", unknownBody);
    const unknownDiscovery = await postAutomationInstance("discover", unknownRequest, unknownBody, testEnv);
    expect(unknownDiscovery.status).toBe(200);
    expect(await unknownDiscovery.json()).toMatchObject({ integrations: [] });
    expect(provisionUnknown).not.toHaveBeenCalled();
    const wrongOriginRequest = await signedInstanceRequest(data.owner, "discover", discoveryBody, null, "https://other.example.test");
    expect((await postAutomationInstance("discover", wrongOriginRequest, discoveryBody, testEnv)).status).toBe(401);
    const substitutedBody = { ...identityBody, integrationId: `${integrationId}-other` };
    expect((await postAutomationInstance("identity", identityRequest, substitutedBody, testEnv)).status).toBe(401);
    const identity = await verifyAutomationInstanceIdentity(identityProof, { origin: reviewOrigin, workspaceId: data.packet.workspaceId,
      definitionId: "typed-intake", integrationId, executorPersonId,
      requestNonce: (identityRequest as { signed: { payload: { nonce: string } } }).signed.payload.nonce });
    expect(identity.description).toMatchObject({ workspaceId: data.packet.workspaceId,
      boardId: data.packet.bindings.boardId, definitionId: "typed-intake", executorPersonId,
      grantId: data.packet.grant.payload.grantId, expiresAt: priorExpiry, adoptionRequired: false });
    expect(identity.description.expiresAt).toBeLessThan(Date.now());
    expect((identityProof as { signed: { signerKeyId: string } }).signed.signerKeyId).toBe(data.automation.device.deviceId);
    expect(persist).not.toHaveBeenCalled();

    const approvalBody = { ...identityBody, approvalBoardId: data.packet.bindings.boardId };
    const approvalRequest = await signedInstanceRequest(data.owner, "identity", approvalBody, integrationId);
    inventory.mockImplementationOnce(async () => { throw new Error("Legacy storage request was rejected"); });
    const inventoryCalls = inventory.mock.calls.length;
    const approvalResponse = await postAutomationInstance("identity", approvalRequest, approvalBody, testEnv);
    expect(approvalResponse.status).toBe(200);
    const approvalIdentity = await verifyAutomationInstanceIdentity(await approvalResponse.json(), { origin: reviewOrigin,
      workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId, executorPersonId,
      requestNonce: (approvalRequest as { signed: { payload: { nonce: string } } }).signed.payload.nonce });
    expect(approvalIdentity.description.boardId).toBe(data.packet.bindings.boardId);
    expect(inventory).toHaveBeenCalledTimes(inventoryCalls);
    const normalInspection = await signedInstanceRequest(data.owner, "identity", identityBody, integrationId);
    const failedInspection = await postAutomationInstance("identity", normalInspection, identityBody, testEnv);
    expect(failedInspection.status).toBe(422);
    expect(await failedInspection.json()).toEqual({ error: "Legacy storage request was rejected" });

    const otherBoard = { ...approvalBody, approvalBoardId: "another-board" };
    const otherBoardRequest = await signedInstanceRequest(data.owner, "identity", otherBoard, integrationId);
    expect((await postAutomationInstance("identity", otherBoardRequest, otherBoard, testEnv)).status).toBe(422);

    const revocationDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
    const revocation = await createWorkspaceDeviceRevocation(data.owner, data.packet.workspaceId,
      data.owner.identity.personId, data.owner.device.deviceId, Automerge.getHeads(revocationDocument), [data.owner.certificate]);
    Automerge.free(revocationDocument);
    const revokedSnapshot = structuredClone(data.packet.initial);
    revokedSnapshot.authorization.authority.deviceRevocations.push({ record: revocation.record, signer: revocation.authority });
    revokedObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...revokedSnapshot })));
    expect((await postAutomationInstance("identity", identityRequest, identityBody, testEnv)).status).toBe(403);
    expect((await postAutomationInstance("identity", approvalRequest, approvalBody, testEnv)).status).toBe(403);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(inventory).toHaveBeenCalledTimes(5);
    expect(download).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("Given a current owner and retained mailbox events, When listing, Then return private route, capped history and a verified executor observation", async () => {
  const integrationId = `legacy-${crypto.randomUUID().replace(/-/g, "")}`;
  const { data, replica: originalReplica, proof: templateProof } = await bindingFixture(integrationId);
  let activeReplica = originalReplica;
  const baseEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const privateAddress = `jobs-${crypto.randomUUID().replace(/-/g, "")}@inbox.example.test`;
  const testEnv = { ...baseEnv, EMAIL_ROUTES_JSON: JSON.stringify([{ id: integrationId, address: privateAddress,
    mailbox: "owner@example.test" }]) } as WorkerEnv;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => activeReplica);
  });

  const longSubject = `Application update ${"S".repeat(700)}`;
  const mime = `From: hiring@example.test\r\nTo: owner@example.test\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <list-${crypto.randomUUID()}@example.test>\r\nSubject: ${longSubject}\r\nContent-Type: text/plain\r\n\r\nRetained application update.`;
  const messageId = mime.match(/Message-ID: ([^\r\n]+)/i)![1]!;
  const eventId = await blindHash(new TextEncoder().encode(`${integrationId}:email:${messageId}`));
  await worker.email({ from: "forwarder@anywhere.test", to: privateAddress, rawSize: new TextEncoder().encode(mime).byteLength,
    raw: new Response(mime).body!, setReject: (reason: string) => { throw new Error(reason); } } as ForwardableEmailMessage, testEnv);

  const decisionEvidence = { event: "rejection" as const,
    distributions: { application_event: { type: "choice" as const, choice: "rejected" as const, confidence: 1,
      probabilities: Object.fromEntries(["applied", "new_opportunity", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"]
        .map(label => [label, label === "rejected" ? 1 : 0])) } }, model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION };
  const { decision, decisionHash } = await hashApplicationBindingDecision(decisionEvidence);
  let bindingId = "";
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => activeReplica);
    const row = ctx.storage.sql.exec<{ event_id: string; source_id: string; body_hash: string; payload: string }>(
      "SELECT * FROM events WHERE event_id = ?", eventId).one();
    const [nonce, ciphertext] = row.payload.split(".");
    const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`TIN/event-key/v1/${reviewStorageSecret}`));
    const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const event = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM",
      iv: decodeBlindBytes(nonce!), additionalData: new TextEncoder().encode(`TIN/event-payload/v1/${eventId}`) }, key,
    decodeBlindBytes(ciphertext!)))) as Extract<AutomationEvent, { source: "email" }>;
    const eventHash = await applicationBindingEventHash(integrationId, data.packet.workspaceId,
      { eventId, sourceId: row.source_id, bodyHash: row.body_hash }, event);
    const reason = "R".repeat(3_000);
    ctx.storage.sql.exec("UPDATE events SET status = 'review', result = ?, updated_at = ? WHERE event_id = ?",
      JSON.stringify({ status: "review", reason, decision }), Date.now(), eventId);
    const signedPayload = { ...templateProof.signed.payload, eventId, eventHash, decisionHash, issuedAt: Date.now() };
    const bindingProof: ApplicationBindingProof = { ...templateProof, signed: await signEnvelope(
      data.owner.privateKeys.devicePrivateKey, signedPayload, data.owner.device.deviceId) };
    bindingId = bindingProof.signed.payload.bindingId;
    await expect(instance.bindEmailApplication(bindingProof, reviewOrigin)).resolves.toMatchObject({ duplicate: false });
    await ctx.storage.deleteAlarm();
  });

  const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId };
  const requestProof = await signedReviewRequest(data.owner, "list", body, integrationId);
  const response = await postApplicationReview("list", requestProof, body, testEnv);
  expect(response.status).toBe(200);
  const mailboxBody = await response.json();
  const mailbox = parseApplicationReviewMailbox(mailboxBody);
  expect(mailbox).toMatchObject({ origin: reviewOrigin, workspaceId: data.packet.workspaceId, definitionId: "typed-intake",
    integrationId, route: { address: privateAddress, mailbox: "owner@example.test" }, receipt: { confirmation: null } });
  expect(mailbox.receipt.events).toEqual([expect.objectContaining({ eventId, status: "review", bindingId })]);
  expect(mailbox.receipt.events[0]!.subject).toHaveLength(500);
  expect(mailbox.receipt.events[0]!.subject.length).toBeLessThanOrEqual(512);
  expect(mailbox.receipt.events[0]!.result?.reason).toHaveLength(2_048);
  const observation = mailbox.observation as { signed: { payload: { nonce: string } } };
  await expect(verifyAutomationObservation(mailbox.observation, { personId: data.automation.identity.personId,
    origin: reviewOrigin, integrationId: "typed-intake", workspaceId: data.packet.workspaceId,
    grantId: data.packet.grant.payload.grantId, nonce: observation.signed.payload.nonce })).resolves.toMatchObject({ state: "active" });
  const cached = await postApplicationReview("list", requestProof, body, testEnv);
  expect(cached.status).toBe(200);
  expect(await cached.json()).toEqual(mailboxBody);

  const nonOwnerProof = await signedReviewRequest(data.automation, "list", body, integrationId);
  expect((await postApplicationReview("list", nonOwnerProof, body, testEnv)).status).toBe(403);
  const serialized = JSON.parse(originalReplica.serialize());
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(serialized.rawDocument));
  const revocation = await createWorkspaceDeviceRevocation(data.owner, data.packet.workspaceId,
    data.owner.identity.personId, data.owner.device.deviceId, Automerge.getHeads(document), [data.owner.certificate]);
  Automerge.free(document);
  serialized.authority.deviceRevocations.push({ record: revocation.record, signer: revocation.authority });
  const recovered = await recoverFixtureAdmission(serialized, data.automation);
  activeReplica = await AutomationReplica.restore(recovered, data.automation, async () => {});
  expect((await postApplicationReview("list", requestProof, body, testEnv)).status).toBe(403);
});

it("Given a retained application receipt for an already Applied card, When owner binds and retries it, Then record notes once without changing its status", async () => {
  const integrationId = `legacy-${crypto.randomUUID().replace(/-/g, "")}`;
  const { data, replica, cardId } = await bindingFixture(integrationId);
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = (env as WorkerEnv).AUTOMATION.getByName(integrationId);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "refreshReplica", async () => replica);
  });
  const mime = `From: hiring@example.test\r\nTo: owner@example.test\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <review-${crypto.randomUUID()}@example.test>\r\nSubject: Application received\r\nContent-Type: text/plain\r\n\r\nWe received your application. No role or vacancy URL.`;
  const sourceMessageId = mime.match(/Message-ID: ([^\r\n]+)/i)![1]!;
  const eventId = await blindHash(new TextEncoder().encode(`${integrationId}:email:${sourceMessageId}`));
  let scheduleEarlierAlarm: ((time: number) => Promise<void>) | undefined;
  await worker.email({ from: "owner@example.test", to: `${integrationId}@example.test`,
    rawSize: new TextEncoder().encode(mime).byteLength, raw: new Response(mime).body!,
    setReject: (reason: string) => { throw new Error(reason); } } as ForwardableEmailMessage, testEnv);
  const sync = vi.spyOn(replica, "sync").mockResolvedValue();
  try {
    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", testEnv);
      setExecutionFixture(instance, "refreshReplica", async () => replica);
      await instance.alarm();
      expect((await instance.getEvent(eventId))).toMatchObject({ status: "review", result: { decision: { event: "applied" } } });
      await ctx.storage.deleteAlarm();
    });

    const reviewBody = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId, eventId, offset: 0 };
    const reviewProof = await signedReviewRequest(data.owner, "review", reviewBody, integrationId);
    const reviewResponse = await postApplicationReview("review", reviewProof, reviewBody, testEnv);
    expect(reviewResponse.status).toBe(200);
    const review = parseApplicationReviewResponse(await reviewResponse.json());
    expect(review).toMatchObject({ origin: reviewOrigin, workspaceId: data.packet.workspaceId, definitionId: "typed-intake",
      integrationId, eventId, status: "review", decisionEvent: "applied", decisionHash: expect.any(String),
      eventHash: expect.any(String), grantId: data.packet.grant.payload.grantId, accessEpoch: 1 });
    const option = review.options.find(value => value.cardId === cardId && value.sourceRecordId !== null);
    expect(option).toMatchObject({ sourceHash: expect.any(String), workflow: { columnId: expect.any(String), changedAt: expect.any(String) } });
    const originalReplica = replica.serialize();
    const binding: ApplicationBindingInput = { bindingId: crypto.randomUUID(), previousBindingId: null,
      origin: reviewOrigin, integrationId, definitionId: "typed-intake", workspaceId: data.packet.workspaceId,
      cardId, grantId: review.grantId, eventId, eventHash: review.eventHash, decisionHash: review.decisionHash!,
      sourceRecordId: option!.sourceRecordId!, sourceHash: option!.sourceHash!, accessEpoch: review.accessEpoch,
      workflow: option!.workflow! };
    const bindingContext = await resolveSigningContext({ profile: data.owner, certificates: [], purpose: "automation-application-binding",
      authorityRevision: "runtime-review-test", binding: {
        origin: binding.origin, integrationId, definitionId: binding.definitionId, workspaceId: binding.workspaceId,
        cardId, grantId: binding.grantId, eventId, eventHash: binding.eventHash, decisionHash: binding.decisionHash,
        sourceRecordId: binding.sourceRecordId, sourceHash: binding.sourceHash, accessEpoch: binding.accessEpoch,
      }, current: async () => ({ personId: data.owner.identity.personId, deviceId: data.owner.device.deviceId,
        authorityRevision: "runtime-review-test" }) });
    const applicationProof = await createApplicationBinding(bindingContext, binding);
    const bindBody = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId, proof: applicationProof };
    const bindRequest = await signedReviewRequest(data.owner, "bind", bindBody, integrationId);
    const bound = await postApplicationReview("bind", bindRequest, bindBody, testEnv);
    expect(bound.status).toBe(200);
    expect(await bound.json()).toMatchObject({ bindingId: binding.bindingId, duplicate: false });
    expect(replica.serialize()).toBe(originalReplica);
    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", testEnv);
      setExecutionFixture(instance, "refreshReplica", async () => replica);
      const schedule = Reflect.get(executionFixture(instance), "scheduleEarlierAlarm");
      if (typeof schedule !== "function") throw new Error("Durable Object alarm scheduler is unavailable");
      scheduleEarlierAlarm = schedule as (time: number) => Promise<void>;
      setExecutionFixture(instance, "scheduleEarlierAlarm", async (time: number) => {
        await ctx.storage.setAlarm(Math.max(time, Date.now() + 10 * 60_000));
      });
    });
    const wrongAction = await postApplicationReview("retry", bindRequest, bindBody, testEnv);
    expect(wrongAction.status).toBe(401);
    for (const changedBody of [
      { ...bindBody, workspaceId: "other-workspace" }, { ...bindBody, definitionId: "other-definition" },
      { ...bindBody, integrationId: "other-integration" },
    ]) expect((await postApplicationReview("bind", bindRequest, changedBody, testEnv)).status).toBe(401);

    const retryRequest = await signedReviewRequest(data.owner, "retry", bindBody, integrationId);
    const firstRetry = await postApplicationReview("retry", retryRequest, bindBody, testEnv);
    expect(firstRetry.status).toBe(200);
    const firstRetryResult = await firstRetry.json();
    expect(firstRetryResult).toMatchObject({ eventId, status: "pending", duplicate: false });
    const exactRetry = await postApplicationReview("retry", retryRequest, bindBody, testEnv);
    expect(exactRetry.status).toBe(200);
    expect(await exactRetry.json()).toEqual(firstRetryResult);
    const changedBody = { ...bindBody, workspaceId: "other-workspace" };
    expect((await postApplicationReview("retry", retryRequest, changedBody, testEnv)).status).toBe(401);

    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", testEnv);
      setExecutionFixture(instance, "refreshReplica", async () => replica);
      expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now() + 5 * 60_000);
      expect((await instance.getEvent(eventId))?.status).toBe("pending");
      expect(readApplicationBindingHistory(ctx.storage, eventId)).toHaveLength(1);
      await ctx.storage.deleteAlarm();
    });
    const alternateProof = await createApplicationBinding(bindingContext,
      { ...binding, bindingId: crypto.randomUUID(), previousBindingId: binding.bindingId });
    const changedNonceBody = { ...bindBody, proof: alternateProof };
    const changedNonceHash = await automationBodyHash(changedNonceBody);
    const changedNonceRequest = { ...retryRequest, signed: await signEnvelope(data.owner.privateKeys.devicePrivateKey,
      { ...retryRequest.signed.payload, bodyHash: changedNonceHash }, data.owner.device.deviceId) };
    expect((await postApplicationReview("retry", changedNonceRequest, changedNonceBody, testEnv)).status).toBe(409);
    await runInDurableObject(stub, async (instance, ctx) => {
      expect((await instance.getEvent(eventId))?.status).toBe("pending");
      expect(readApplicationBindingHistory(ctx.storage, eventId)).toHaveLength(1);
      if (scheduleEarlierAlarm) setExecutionFixture(instance, "scheduleEarlierAlarm", scheduleEarlierAlarm);
      await instance.alarm();
      expect((await instance.getEvent(eventId))).toMatchObject({ status: "applied", result: { action: { kind: "noted-application", cardId, bindingId: binding.bindingId } } });
      expect(replica.candidates().find(candidate => candidate.cardId === cardId)?.columnId).toBe(data.packet.bindings.columns.applied);
      const noted = JSON.parse(replica.serialize()).rawDocument;
      ctx.storage.sql.exec("UPDATE events SET status = 'pending', next_attempt_at = 0 WHERE event_id = ?", eventId);
      await instance.alarm();
      expect((await instance.getEvent(eventId))?.status).toBe("applied");
      expect(JSON.parse(replica.serialize()).rawDocument).toBe(noted);
      await ctx.storage.deleteAlarm();
    });
  } finally {
    try {
      if (scheduleEarlierAlarm) await runInDurableObject(stub, async (instance, ctx) => {
        try { setExecutionFixture(instance, "scheduleEarlierAlarm", scheduleEarlierAlarm); }
        finally { await ctx.storage.deleteAlarm(); }
      });
    } finally { sync.mockRestore(); }
  }
});

it("Given a signed owner mail binding with distinct legacy routing and definition IDs, When current source and workflow match, Then accept without changing the card", async () => {
  const { replica, event, proof } = await bindingFixture();
  const before = replica.serialize();
  expect(proof.signed.payload.definitionId).toBe("typed-intake");
  expect(proof.signed.payload.integrationId).toBe("legacy-routing-id");
  await expect(replica.verifyApplicationBindingForRuntime(proof, event)).resolves.toMatchObject({ cardId: proof.signed.payload.cardId });
  expect(replica.serialize()).toBe(before);
});

it("Given a valid owner proof, When its current original, workflow or grant differs, Then reject rather than apply stale intent", async () => {
  const { replica, event, proof, data } = await bindingFixture();
  for (const patch of [{ sourceRecordId: "missing-original" }, { sourceHash: "D".repeat(43) },
    { grantId: "other-grant" }, { accessEpoch: 9 }, { definitionId: "other-definition" },
    { workflow: { ...proof.signed.payload.workflow, columnId: "wrong-column" } }]) {
    const changed = { ...proof, signed: await signEnvelope(data.owner.privateKeys.devicePrivateKey,
      { ...proof.signed.payload, ...patch }, data.owner.device.deviceId) };
    await expect(replica.verifyApplicationBindingForRuntime(changed, event)).rejects.toThrow();
  }
});

it("Given a historically valid owner binding, When its signing device is now revoked, Then current Rust policy denies the binding", async () => {
  const { replica, event, proof, data } = await bindingFixture();
  const state = JSON.parse(replica.serialize());
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(state.rawDocument));
  const revocation = await createWorkspaceDeviceRevocation(data.owner, data.packet.workspaceId,
    data.owner.identity.personId, data.owner.device.deviceId, Automerge.getHeads(document), [data.owner.certificate]);
  Automerge.free(document);
  state.authority.deviceRevocations.push({ record: revocation.record, signer: revocation.authority });
  const restored = await AutomationReplica.restore(await recoverFixtureAdmission(state, data.automation), data.automation, async () => {});
  await expect(restored.verifyApplicationBindingForRuntime(proof, event)).rejects.toThrow(/owner|revoked|authority/i);
});

it.each(["confirmed", "lost-receipt", "corrected", "stale-workflow", "deleted"])("Given retained ambiguous rejection mail with scenario=%s, When its owner binds and retries, Then preserve classification and current intent", async scenario => {
  const lostReceipt = scenario === "lost-receipt";
  const correction = scenario === "corrected";
  const staleWorkflow = scenario === "stale-workflow";
  const id = `binding-${crypto.randomUUID()}`;
  const { replica, proof: initialProof, data, cardId } = await bindingFixture(id);
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const storageSecret = "test-only-binding-storage-secret-with-at-least-thirty-two-bytes";
  const ai = { run: vi.fn(async () => { throw new Error("Bound retry must use retained classification"); }) };
  const testEnv = { ...env, EVENT_STORAGE_SECRET: storageSecret, AI: ai,
    INTEGRATIONS_JSON: JSON.stringify([{ id, workspaceId: data.packet.workspaceId,
      scope: { version: 1, ...data.packet.bindings, expiresAt: "2099-01-01T00:00:00.000Z" },
      emailAddress: `${id}@example.test`, allowedForwarders: ["owner@example.test"] }]) } as WorkerEnv;
  const mime = `From: hiring@upvest.example.test\r\nTo: owner@example.test\r\nDate: ${new Date(Date.now() + 60_000).toUTCString()}\r\nMessage-ID: <bound-rejection@example.test>\r\nSubject: Application update\r\nContent-Type: text/plain\r\n\r\nUpvest declined an application. No role or vacancy URL.`;
  const eventId = await blindHash(new TextEncoder().encode(`${id}:email:<bound-rejection@example.test>`));
  await worker.email({ from: "owner@example.test", to: `${id}@example.test`, rawSize: mime.length,
    raw: new Response(mime).body!, setReject: (reason: string) => { throw new Error(reason); } } as ForwardableEmailMessage, testEnv);
  const { decision, decisionHash } = await hashApplicationBindingDecision({ event: "rejection",
    distributions: { application_event: { type: "choice", choice: "rejected", confidence: 1,
      probabilities: Object.fromEntries(["applied", "new_opportunity", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"].map(label => [label, label === "rejected" ? 1 : 0])) } },
    model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION });
  const sync = vi.spyOn(replica, "sync").mockResolvedValue();
  try {
    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", testEnv);
      setExecutionFixture(instance, "refreshReplica", async () => replica);
      const row = ctx.storage.sql.exec<{ event_id: string; source_id: string; body_hash: string; payload: string }>(
        "SELECT * FROM events WHERE event_id = ?", eventId).one();
      const [nonce, ciphertext] = row.payload.split(".");
      const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode(`TIN/event-key/v1/${storageSecret}`)), "AES-GCM", false, ["decrypt"]);
      const event = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM",
        iv: decodeBlindBytes(nonce!), additionalData: new TextEncoder().encode(`TIN/event-payload/v1/${eventId}`) }, key,
      decodeBlindBytes(ciphertext!)))) as Extract<AutomationEvent, { source: "email" }>;
      const eventHash = await applicationBindingEventHash(id, data.packet.workspaceId,
        { eventId, sourceId: row.source_id, bodyHash: row.body_hash }, event);
      let proof = { ...initialProof, signed: await signEnvelope(data.owner.privateKeys.devicePrivateKey,
        { ...initialProof.signed.payload, eventId, eventHash, decisionHash }, data.owner.device.deviceId) };
      ctx.storage.sql.exec("UPDATE events SET status = 'review', result = ? WHERE event_id = ?",
        JSON.stringify({ status: "review", reason: "Ambiguous application", source: { type: "email", receivedAt: event.receivedAt }, decision }), eventId);
      await ctx.storage.deleteAlarm();
      await expect(instance.bindEmailApplication(proof, "https://automation.example.test")).resolves.toMatchObject({ duplicate: false });
      const registration = { integrationId: id, workspaceId: data.packet.workspaceId, ownerPersonId: data.owner.identity.personId };
      ctx.storage.sql.exec("INSERT INTO automation_registration (singleton, owner_id, workspace_id, integration_id) VALUES (1, ?, ?, ?)",
        registration.ownerPersonId, registration.workspaceId, registration.integrationId);
      await expect(instance.retryEmail(registration, eventId)).rejects.toThrow(/signed application-binding retry/);
      expect((await instance.getEvent(eventId))?.status).toBe("review");
      expect(await ctx.storage.getAlarm()).toBeNull();
      expect(replica.candidates().find(candidate => candidate.cardId === cardId)?.columnId).toBe(data.packet.bindings.columns.applied);
      expect(readApplicationBindingHistory(ctx.storage, eventId)).toHaveLength(1);
      if (correction) {
        const superseded = proof;
        proof = { ...proof, signed: await signEnvelope(data.owner.privateKeys.devicePrivateKey,
          { ...proof.signed.payload, bindingId: crypto.randomUUID(), previousBindingId: proof.signed.payload.bindingId }, data.owner.device.deviceId) };
        await instance.bindEmailApplication(proof, "https://automation.example.test");
        await expect(instance.bindEmailApplication(superseded, "https://automation.example.test")).rejects.toThrow(/superseded|changed/i);
        await expect(instance.retryBoundEmailApplication(superseded, "https://automation.example.test")).rejects.toThrow(/changed/i);
      }
      await instance.retryBoundEmailApplication(proof, "https://automation.example.test");
      if (scenario === "deleted") {
        const control = vi.spyOn(replica, "controlForRuntime").mockReturnValue({ state: "deleted", heads: [] });
        try { await instance.alarm(); } finally { control.mockRestore(); }
        expect((await instance.getEvent(eventId))).toMatchObject({ status: "review", result: { decision } });
        expect(replica.appliedForRuntime(eventId)).toBeUndefined();
        expect(readApplicationBindingAudit(ctx.storage, eventId).map(entry => entry.kind)).toEqual(["saved"]);
        expect(ai.run).not.toHaveBeenCalled();
        expect(await ctx.storage.getAlarm()).toBeNull();
        return;
      }
      if (lostReceipt) sync.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Storage receipt response lost"));
      if (staleWorkflow) sync.mockImplementationOnce(async () => {
        await replica.moveCard("concurrent-interview", cardId, data.packet.bindings.columns.interview, proof.signed.payload.workflow);
      });
      await instance.alarm();
      if (staleWorkflow) {
        expect((await instance.getEvent(eventId))).toMatchObject({ status: "review", result: { decision } });
        expect(replica.appliedForRuntime(eventId)).toBeUndefined();
        expect(replica.candidates().find(candidate => candidate.cardId === cardId)?.columnId).toBe(data.packet.bindings.columns.interview);
        expect(readApplicationBindingAudit(ctx.storage, eventId).map(entry => entry.kind)).toEqual(["saved"]);
        expect(ai.run).not.toHaveBeenCalled();
        await ctx.storage.deleteAlarm();
        return;
      }
      if (lostReceipt) {
        expect((await instance.getEvent(eventId))).toMatchObject({ status: "pending", result: { decision } });
        expect(readApplicationBindingAudit(ctx.storage, eventId).map(audit => audit.kind)).toEqual(["saved"]);
        const changeHash = replica.appliedForRuntime(eventId)?.changeHash;
        ctx.storage.sql.exec("UPDATE events SET next_attempt_at = 0 WHERE event_id = ?", eventId);
        await instance.alarm();
        expect(replica.appliedForRuntime(eventId)?.changeHash).toBe(changeHash);
      }
      expect(ai.run).not.toHaveBeenCalled();
      expect((await instance.getEvent(eventId))).toMatchObject({ status: "applied", result: { decision, action: { cardId,
        columnId: data.packet.bindings.columns.rejected, bindingId: proof.signed.payload.bindingId } } });
      expect(replica.appliedForRuntime(eventId)?.changeHash).toMatch(/^[0-9a-f]{64}$/);
      const audit = readApplicationBindingAudit(ctx.storage, eventId);
      expect(audit.map(entry => entry.kind)).toEqual(correction ? ["saved", "saved", "applied"] : ["saved", "applied"]);
      expect(audit.at(-1)).toMatchObject({ bindingId: proof.signed.payload.bindingId, kind: "applied", changeHash: replica.appliedForRuntime(eventId)?.changeHash });
      await expect(instance.bindEmailApplication(proof, "https://automation.example.test")).resolves.toMatchObject({ duplicate: true });
      expect(readApplicationBindingHistory(ctx.storage, eventId)).toHaveLength(correction ? 2 : 1);
      await ctx.storage.deleteAlarm();
    });
  } finally { sync.mockRestore(); }
});

async function typedFixture(subjectPersonId?: string, email = false, typeVersion: 1 | 2 = 1, appliedColumn = email) {
  const data = await fixture(subjectPersonId, appliedColumn);
  if (typeVersion === 2) data.packet.grant = await createAutomationWorkspaceGrant(data.owner,
    data.packet.workspaceId, data.packet.grant.payload.personId, { ...data.packet.grant.payload.automation!, version: 2 });
  const payload = parseAutomationDefinition({ kind: "automation-definition", version: 1, id: "typed-intake", name: "Job intake",
    type: "job-intake" as const, typeVersion, parameters: { sources: email ? ["website" as const, "email" as const] : ["website" as const] },
    permissions: [...automationTypes.find(type => type.version === typeVersion)!.permissions],
    scope: { workspaceId: data.packet.workspaceId, boardId: data.packet.bindings.boardId, grantId: data.packet.grant.payload.grantId } });
  const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, payload, data.owner.device.deviceId);
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const added = await executeCommand(document, { kind: "createAutomation", definition: payload, approval: JSON.stringify({ definition, grant: data.packet.grant }),
    executor: { origin: "https://automation.example.test", personId: data.packet.grant.payload.personId } }, data.owner);
  if (!added.ok) throw new Error(added.error.message);
  const signed = await ownerSnapshot(added.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(added.value.newDoc);
  return { ...data, packet: { ...data.packet, version: 2 as const, definition, initial: signed } };
}

it("reads exactly one matching CV from admitted workspace templates", async () => {
  const { owner, automation, packet } = await typedFixture();
  let document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(packet.initial.document));
  async function addTemplate(title: string, markdown: string) {
    const id = crypto.randomUUID();
    const added = await executeCommand(document, { kind: "createTemplate", id, title, markdown }, owner);
    if (!added.ok) throw new Error(added.error.message);
    Automerge.free(document);
    document = added.value.newDoc;
    return id;
  }
  try {
    await addTemplate("Private notes", "Unrelated template");
    const id = await addTemplate("CV", "# CV\nRuby experience");
    const replica = await AutomationReplica.activate({ ...packet, initial: await ownerSnapshot(document, owner, packet) }, automation);
    expect(replica.applicationCvTemplate("CV")).toEqual({ ownerPersonId: owner.identity.personId,
      workspaceId: packet.workspaceId, template: { id, title: "CV", markdown: "# CV\nRuby experience" } });
    expect(() => replica.applicationCvTemplate("Missing")).toThrow("CV template unavailable");

    await addTemplate("CV", "# Duplicate");
    const ambiguous = await AutomationReplica.activate({ ...packet, initial: await ownerSnapshot(document, owner, packet) }, automation);
    expect(() => ambiguous.applicationCvTemplate("CV")).toThrow("CV template unavailable");
  } finally { Automerge.free(document); }
});

it.each(["paused", "deleted"] as const)("Given a %s expired automation with a durable pending object, When its storage policy is refreshed, Then change only the Rusty revision and retain exact executor progress", async state => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const stored = JSON.parse(replica.serialize());
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument));
  const controlled = await executeCommand(document, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state }, data.owner);
  if (!controlled.ok) throw new Error(controlled.error.message);
  const snapshot = await ownerSnapshot(controlled.value.newDoc, data.owner, data.packet);
  stored.rawDocument = snapshot.document;
  stored.authorizations = snapshot.authorization.records;
  stored.authority = snapshot.authorization.authority;
  stored.applied = { "retained-event": { kind: "lead", cardId: "retained-card", changeHash: "retained-change" } };
  const plaintext = new TextEncoder().encode("exact encrypted pending snapshot bytes");
  stored.pending = { requestId: crypto.randomUUID(), hash: await blindHash(plaintext), bytes: plaintext.byteLength,
    revision: "captured-revision", identity: "captured-identity",
    object: await encryptBlindObject(stored.blind.scopeId, stored.blind.keyEpoch,
      decodeBlindBytes(stored.blind.contentKey), plaintext) };
  stored.blind.cursor = 17;
  stored.blind.lastUploaded = "B".repeat(43);
  stored.replication.generation = 7;
  stored.replication.uploadedRevision = "confirmed-content";
  stored.replication.contentIdentity = "workspace-content-identity";
  const before = await recoverFixtureAdmission(stored, data.automation);
  Object.assign(stored, JSON.parse(before));
  const applied = structuredClone(stored.applied);
  const priorExpiry = data.packet.grant.payload.automation!.expiresAt;
  const saves: string[] = [];
  const persist = async (next: string) => { saves.push(next); };
  const guard = vi.fn(async () => {});
  vi.useFakeTimers();
  vi.setSystemTime(priorExpiry + 1);
  try {
    const inspector = await AutomationReplica.refreshStoragePolicy(before, data.automation, 2, persist, guard);
    expect(saves).toHaveLength(1);
    const refreshed = JSON.parse(saves[0]!);
    const expected = structuredClone(stored);
    expected.blind.policyRevision = 2;
    expected.replication.binding = canonicalBlindJson([expected.workspaceId, expected.blind.origin, expected.blind.scopeId,
      expected.blind.keyEpoch, expected.blind.policyRevision, expected.blind.servicePublicKey,
      expected.blind.readToken, expected.blind.writeToken, expected.blind.contentKey]);
    expect(refreshed).toEqual(expected);
    expect(refreshed.applied).toEqual(applied);
    const description = inspector.describe(reviewOrigin, data.packet.workspaceId, "typed-intake");
    expect(description.state).toBe(state);
    expect(description.storage).toEqual({ origin: data.packet.blind.origin, scopeId: data.packet.blind.scopeId,
      keyEpoch: data.packet.blind.keyEpoch, servicePublicKey: data.packet.blind.servicePublicKey,
      policyRevision: 2 });
    expect(JSON.stringify(description)).not.toContain(data.packet.blind.contentKey);
    expect(JSON.stringify(description)).not.toContain(data.packet.blind.readToken);
    expect(JSON.stringify(description)).not.toContain(data.packet.blind.writeToken);
    expect(guard.mock.calls.length).toBeGreaterThanOrEqual(3);

    const second = await AutomationReplica.refreshStoragePolicy(saves[0]!, data.automation, 2, persist, guard);
    expect(saves).toHaveLength(1);
    expect(second.describe(reviewOrigin, data.packet.workspaceId, "typed-intake").state).toBe(state);
  } finally {
    vi.useRealTimers();
    Automerge.free(document);
    Automerge.free(controlled.value.newDoc);
  }
})

it("Given a stale or failed storage revision refresh, When publication is attempted, Then preserve the prior durable bytes", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const serialized = replica.serialize();
  const writes: string[] = [];
  const persist = async (next: string) => { writes.push(next); };
  await expect(AutomationReplica.refreshStoragePolicy(serialized, data.automation, 0, persist, () => {})).rejects.toThrow(/revision/i);
  expect(writes).toHaveLength(0);

  let durable = serialized;
  await expect(AutomationReplica.refreshStoragePolicy(serialized, data.automation, 2, async () => {
    throw new Error("Durable publication aborted");
  }, () => {})).rejects.toThrow("Durable publication aborted");
  expect(durable).toBe(serialized);

  let checks = 0;
  await expect(AutomationReplica.refreshStoragePolicy(serialized, data.automation, 2, async next => { durable = next; }, () => {
    checks++;
    if (checks === 4) throw new Error("Current owner changed after publication");
  })).rejects.toThrow("Current owner changed after publication");
  expect(durable).not.toBe(serialized);
  expect(JSON.parse(durable).blind.policyRevision).toBe(2);
})

function rotatedStorageCredentials(blind: AutomationActivationPacket["blind"]) {
  const key = () => encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32)));
  return { ...blind, ...rotateReplicaContentKeys(blind, key()), readToken: key(), writeToken: key(),
    policyRevision: blind.policyRevision + 1, lastUploaded: "" };
}

it.each(["paused", "deleted"] as const)("Given an expired %s Worker, when the owner authorizes storage credential rotation, then only credentials, storage binding and fresh acknowledgment state change", async state => {
  const data = await typedFixture()
  const replica = await AutomationReplica.activate(data.packet, data.automation)
  const stored = JSON.parse(replica.serialize())
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument))
  const controlled = await executeCommand(document, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state }, data.owner)
  if (!controlled.ok) throw new Error(controlled.error.message)
  const snapshot = await ownerSnapshot(controlled.value.newDoc, data.owner, data.packet)
  stored.rawDocument = snapshot.document
  stored.authorizations = snapshot.authorization.records
  stored.authority = snapshot.authorization.authority
  stored.applied = { "retained-event": { kind: "lead", cardId: "retained-card", changeHash: "retained-change" } }
  stored.blind.cursor = 17
  stored.blind.lastUploaded = "B".repeat(43)
  stored.replication.generation = 7
  stored.replication.uploadedRevision = "old-confirmed-content"
  stored.replication.contentIdentity = "workspace-content-identity"
  const before = await recoverFixtureAdmission(stored, data.automation);
  Object.assign(stored, JSON.parse(before))
  const nextBlind = rotatedStorageCredentials(stored.blind)
  const saves: string[] = []
  const guard = vi.fn(async () => {})
  const priorExpiry = stored.grant.payload.automation.expiresAt
  vi.useFakeTimers()
  vi.setSystemTime(priorExpiry + 1)
  try {
    const inspector = await AutomationReplica.rotateStorageCredentials(before, data.automation, nextBlind,
      async value => { saves.push(value) }, guard)
    expect(saves).toHaveLength(1)
    const after = JSON.parse(saves[0]!)
    const expected = structuredClone(stored)
    expected.version = 6
    expected.blind = { ...expected.blind, ...nextBlind, cursor: 17, lastUploaded: "" }
    delete expected.blind.preferenceRevision
    delete expected.replication.uploadedRevision
    expected.replication.generation = 8
    expected.replication.binding = canonicalBlindJson([expected.workspaceId, expected.blind.origin, expected.blind.scopeId,
      expected.blind.keyEpoch, expected.blind.policyRevision, expected.blind.servicePublicKey,
      expected.blind.readToken, expected.blind.writeToken, expected.blind.contentKey,
      { historicalContentKeys: expected.blind.historicalContentKeys }])
    expect(after).toEqual(expected)
    expect(after.grant).toEqual(stored.grant)
    expect(after.authority).toEqual(stored.authority)
    expect(after.rawDocument).toBe(stored.rawDocument)
    expect(after.authorizations).toEqual(stored.authorizations)
    expect(after.definition).toEqual(stored.definition)
    expect(after.bindings).toEqual(stored.bindings)
    expect(after.applied).toEqual(stored.applied)
    expect(after.historyUsage).toEqual(stored.historyUsage)
    expect(inspector.describe(reviewOrigin, data.packet.workspaceId, "typed-intake").state).toBe(state)

    await AutomationReplica.rotateStorageCredentials(saves[0]!, data.automation, nextBlind,
      async value => { saves.push(value) }, guard)
    expect(saves).toHaveLength(1)
    expect(guard.mock.calls.length).toBeGreaterThanOrEqual(4)
  } finally {
    vi.useRealTimers()
    Automerge.free(document)
    Automerge.free(controlled.value.newDoc)
  }
});

it("Given a mutable target, when it changes during the authority guard, then rotation uses its entry snapshot", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const before = replica.serialize();
  const prior = JSON.parse(before).blind;
  const nextBlind = rotatedStorageCredentials(prior);
  const originalReadToken = nextBlind.readToken;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const guard = async () => {
    if (first) { first = false; await barrier; }
  };
  const saved: string[] = [];
  const rotation = AutomationReplica.rotateStorageCredentials(before, data.automation, nextBlind,
    async value => { saved.push(value); }, guard);
  nextBlind.readToken = prior.readToken;
  release();
  await rotation;
  expect(saved).toHaveLength(1);
  expect(JSON.parse(saved[0]!).blind.readToken).toBe(originalReadToken);
});

it("Given a pending Worker upload, when credentials are rotated before exact drain, then preserve the original serialized bytes", async () => {
  const data = await typedFixture()
  const replica = await AutomationReplica.activate(data.packet, data.automation)
  const stored = JSON.parse(replica.serialize())
  stored.pending = { requestId: "saved-request", hash: "A".repeat(43), bytes: 1,
    object: { version: 1, scopeId: stored.blind.scopeId, keyEpoch: stored.blind.keyEpoch, nonce: "A".repeat(16), ciphertext: "A".repeat(23) } }
  const before = JSON.stringify(stored)
  const persist = vi.fn(async () => {})
  await expect(AutomationReplica.rotateStorageCredentials(before, data.automation, rotatedStorageCredentials(stored.blind),
    persist, () => {})).rejects.toThrow(/pending/i)
  expect(persist).not.toHaveBeenCalled()
});

it("Given a malformed or non-monotonic storage target, when rotation is attempted, then reject before persistence", async () => {
  const data = await typedFixture()
  const replica = await AutomationReplica.activate(data.packet, data.automation)
  const before = replica.serialize()
  const prior = JSON.parse(before).blind
  const valid = rotatedStorageCredentials(prior)
  const invalid: AutomationActivationPacket["blind"][] = [
    { ...valid, origin: "https://other.example.test" },
    { ...valid, scopeId: "other-scope" },
    { ...valid, servicePublicKey: encodeBlindBytes(new Uint8Array(32).fill(44)) },
    { ...valid, keyEpoch: prior.keyEpoch },
    { ...valid, policyRevision: prior.policyRevision },
    { ...valid, historicalContentKeys: undefined },
  ]
  const persist = vi.fn(async () => {})
  for (const nextBlind of invalid) {
    await expect(AutomationReplica.rotateStorageCredentials(before, data.automation, nextBlind,
      persist, () => {})).rejects.toThrow()
  }
  expect(persist).not.toHaveBeenCalled()
});

it("Given a queued Worker on an older conflicting epoch, when owner prepares joined-key recovery, then drain once, freeze execution and commit new access atomically", async () => {
  const integrationId = `rotate-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = await typedFixture();
  const reads: string[] = [];
  const writes: Array<{ token: string; object: unknown; requestId: string | undefined }> = [];
  let acceptUpload = false;
  const transport: ReplicaTransport = {
    inventory: async (access, after) => { reads.push(access.readToken); return { objects: [], cursor: after, hasMore: false }; },
    download: async () => { throw new Error("No rotation download expected"); },
    upload: async (access, object, requestId) => {
      writes.push({ token: access.writeToken, object: structuredClone(object), requestId });
      if (!acceptUpload) throw new Error("Upload reply lost before rotation");
      return signedReceipt(access, object, requestId);
    },
  };
  data.packet.transport = transport;
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  await replica.createLead("rotation-pending-event", { company: "Acme", role: "Engineer", source: { origin: "website" } }, {});
  await expect(replica.sync()).rejects.toThrow("Upload reply lost before rotation");
  const stored = JSON.parse(replica.serialize());
  stored.blind.cursor = 17;
  stored.applied = { "retained-event": { kind: "lead", cardId: "retained-card", changeHash: "A".repeat(43) } };
  const before = JSON.stringify(stored);
  const oldPending = structuredClone(stored.pending);
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = testEnv.AUTOMATION.getByName(integrationId);
  await stub.saveReplicaState(reviewStorageSecret, before);
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation,
      inspector: await AutomationReplica.inspectForManagement((await executionFixture(instance).loadReplicaState(reviewStorageSecret))!,
        data.automation, next => executionFixture(instance).saveReplicaState(reviewStorageSecret, next), transport) }));
  });

  acceptUpload = true;
  const transitionId = crypto.randomUUID();
  const storage = { origin: stored.blind.origin, scopeId: stored.blind.scopeId, keyEpoch: stored.blind.keyEpoch,
    servicePublicKey: stored.blind.servicePublicKey };
  const prepareBody = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake",
    executorPersonId: data.automation.identity.personId, integrationId, storage, transitionId };
  const prepareProof = await signedInstanceRequest(data.owner, "prepare-storage-rotation", prepareBody, integrationId);
  const prepared = await postAutomationInstance("prepare-storage-rotation", prepareProof, prepareBody, testEnv);
  expect(prepared.status, JSON.stringify(await prepared.clone().json())).toBe(200);
  const preparedBytes = (await stub.loadReplicaState(reviewStorageSecret))!;
  const preparedState = JSON.parse(preparedBytes);
  expect(preparedState.pending).toBeUndefined();
  expect(preparedState.grant).toEqual(stored.grant);
  expect(preparedState.rawDocument).toBe(stored.rawDocument);
  expect(preparedState.blind.cursor).toBe(17);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual({ token: stored.blind.writeToken, object: oldPending.object, requestId: oldPending.requestId });
  expect(writes[1]).toEqual(writes[0]);
  await runInDurableObject(stub, async (instance, ctx) => {
    expect((await instance.getEvent("rotation-queued-work"))).toBeNull();
    ctx.storage.sql.exec(`INSERT INTO events (event_id, source, source_id, body_hash, payload, status, created_at, updated_at, next_attempt_at)
      VALUES (?, 'website', ?, ?, 'encrypted-placeholder', 'pending', ?, ?, 0)`, "rotation-queued-work", "rotation-queued-work",
      "B".repeat(43), Date.now(), Date.now());
    await instance.alarm();
    const row = ctx.storage.sql.exec<{ status: string; attempt: number }>(
      "SELECT status, attempt FROM events WHERE event_id = ?", "rotation-queued-work").one();
    expect(row).toEqual({ status: "pending", attempt: 0 });
  });

  const { mergeReplicaContentKeyVariants } = await import("../../../src/domain/replicaContentKeys");
  const fresh = () => encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32)));
  const sibling = { ...stored.blind, contentKey: fresh() };
  const newer = { ...stored.blind, ...rotateReplicaContentKeys(stored.blind, fresh()) };
  const nextBlind = { ...rotatedStorageCredentials(stored.blind),
    ...mergeReplicaContentKeyVariants([stored.blind, sibling, newer], fresh()) };
  const receipt = await signedRustyWriterPolicyReceipt(nextBlind, data.owner.identity.personId);
  const rotateBody = { ...prepareBody, credentials: nextBlind, receipt };
  const rotationProof = await signedInstanceRequest(data.owner, "rotate-storage", rotateBody, integrationId);
  const readsBeforeRotate = reads.length;
  const rotated = await postAutomationInstance("rotate-storage", rotationProof, rotateBody, testEnv);
  expect(rotated.status, JSON.stringify(await rotated.clone().json())).toBe(200);
  const identity = await rotated.json();
  expect(identity).not.toHaveProperty("synced");
  expect((await verifyAutomationInstanceIdentity(identity, { origin: reviewOrigin, workspaceId: rotateBody.workspaceId,
    definitionId: rotateBody.definitionId, integrationId, executorPersonId: rotateBody.executorPersonId,
    requestNonce: rotationProof.signed.payload.nonce })).description.storage).toEqual({ ...storage,
      keyEpoch: nextBlind.keyEpoch, policyRevision: nextBlind.policyRevision });
  expect(JSON.stringify(identity)).not.toContain("contentKey");
  expect(reads.slice(readsBeforeRotate).length).toBeGreaterThan(0);
  expect(reads.slice(readsBeforeRotate).every(token => token === nextBlind.readToken)).toBe(true);
  expect(writes).toHaveLength(2);

  const afterBytes = (await stub.loadReplicaState(reviewStorageSecret))!;
  const after = JSON.parse(afterBytes);
  expect(after.grant).toEqual(stored.grant);
  expect(after.definition).toEqual(stored.definition);
  expect(after.rawDocument).toBe(stored.rawDocument);
  expect(after.authorizations).toEqual(stored.authorizations);
  expect(after.authority).toEqual(stored.authority);
  expect(after.applied).toEqual(stored.applied);
  expect(after.pending).toBeUndefined();
  expect(after.blind).toMatchObject({ origin: stored.blind.origin, scopeId: stored.blind.scopeId,
    workspaceId: stored.blind.workspaceId, servicePublicKey: stored.blind.servicePublicKey, keyEpoch: nextBlind.keyEpoch,
    cursor: 17, lastUploaded: "", readToken: nextBlind.readToken, writeToken: nextBlind.writeToken,
    contentKey: nextBlind.contentKey, historicalContentKeys: nextBlind.historicalContentKeys, historicalContentKeyVariants: nextBlind.historicalContentKeyVariants,
    policyRevision: nextBlind.policyRevision });
  expect(after.replication.generation).toBe(JSON.parse(preparedBytes).replication.generation + 1);
  expect(after.replication.uploadedRevision).toBeUndefined();
  await runInDurableObject(stub, async (instance, ctx) => {
    expect((await instance.getEvent("rotation-queued-work"))?.status).toBe("pending");
    expect(ctx.storage.sql.exec("SELECT singleton FROM automation_storage_transition WHERE singleton = 1").toArray()).toHaveLength(0);
    expect(ctx.storage.sql.exec("SELECT transition_id FROM automation_storage_transition_completed WHERE singleton = 1").one())
      .toEqual({ transition_id: transitionId });
  });

  // Simulate a lost response recovered with a new request nonce and the exact same target.
  const retryProof = await signedInstanceRequest(data.owner, "rotate-storage", rotateBody, integrationId);
  const retry = await postAutomationInstance("rotate-storage", retryProof, rotateBody, testEnv);
  expect(retry.status, JSON.stringify(await retry.clone().json())).toBe(200);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(afterBytes);
  expect(writes).toHaveLength(2);
  expect(oldPending.object.keyEpoch).toBe(stored.blind.keyEpoch);

  // Retrying a completed transition must bind the whole retained keyring, including ambiguous epochs.
  const changedHistoryBody = { ...rotateBody, credentials: { ...nextBlind, historicalContentKeys: undefined,
    historicalContentKeyVariants: { "1": [stored.blind.contentKey,
      encodeBlindBytes(new Uint8Array(32).fill(91))].sort() } } };
  const changedHistoryProof = await signedInstanceRequest(data.owner, "rotate-storage", changedHistoryBody, integrationId);
  expect((await postAutomationInstance("rotate-storage", changedHistoryProof, changedHistoryBody, testEnv)).status).not.toBe(200);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(afterBytes);

  const unauthorizedRetryProof = await signedInstanceRequest(data.automation, "rotate-storage", rotateBody, integrationId);
  expect((await postAutomationInstance("rotate-storage", unauthorizedRetryProof, rotateBody, testEnv)).status).toBe(403);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(afterBytes);
});

it("Given a prepared frozen Worker, when receipt or current Owner proof is invalid, then preserve frozen bytes", async () => {
  const integrationId = `rotate-denied-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = await typedFixture();
  const transport: ReplicaTransport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("No rotation download expected"); }, upload: signedReceipt };
  data.packet.transport = transport;
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = testEnv.AUTOMATION.getByName(integrationId);
  await stub.saveReplicaState(reviewStorageSecret, replica.serialize());
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation,
      inspector: await AutomationReplica.inspectForManagement((await executionFixture(instance).loadReplicaState(reviewStorageSecret))!,
        data.automation, next => executionFixture(instance).saveReplicaState(reviewStorageSecret, next), transport) }));
  });
  const prior = JSON.parse(replica.serialize());
  const transitionId = crypto.randomUUID();
  const storage = { origin: prior.blind.origin, scopeId: prior.blind.scopeId, keyEpoch: prior.blind.keyEpoch,
    servicePublicKey: prior.blind.servicePublicKey };
  const base = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake",
    executorPersonId: data.automation.identity.personId, integrationId, storage, transitionId };
  const prepareProof = await signedInstanceRequest(data.owner, "prepare-storage-rotation", base, integrationId);
  expect((await postAutomationInstance("prepare-storage-rotation", prepareProof, base, testEnv)).status).toBe(200);
  const frozenBytes = (await stub.loadReplicaState(reviewStorageSecret))!;
  const nextBlind = rotatedStorageCredentials(prior.blind);
  const receipt = await signedRustyWriterPolicyReceipt(nextBlind, data.owner.identity.personId);
  const validBody = { ...base, credentials: nextBlind, receipt };
  const invalidReceiptBody = { ...validBody, receipt: { ...receipt, signature: "A".repeat(86) } };
  const badReceiptProof = await signedInstanceRequest(data.owner, "rotate-storage", invalidReceiptBody, integrationId);
  const badReceipt = await postAutomationInstance("rotate-storage", badReceiptProof, invalidReceiptBody, testEnv);
  expect(badReceipt.status).toBe(422);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(frozenBytes);

  const changedOwnerProof = await signedInstanceRequest(data.automation, "rotate-storage", validBody, integrationId);
  const changedOwner = await postAutomationInstance("rotate-storage", changedOwnerProof, validBody, testEnv);
  expect(changedOwner.status).toBe(403);
  expect(await stub.loadReplicaState(reviewStorageSecret)).toBe(frozenBytes);
});

it("Given explicit intake v2, when creating a mislabeled card, then its extracted original is signed atomically and survives restore and duplicate delivery", async () => {
  const data = await typedFixture(undefined, false, 2);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const before = JSON.parse(replica.serialize());
  const normalized = { company: "Wrong company label", role: "Wrong role label", jobUrl: "https://jobs.example.test/upvest/123",
    source: { origin: "website" as const, page: { url: "https://jobs.example.test/upvest/123", finalUrl: "https://jobs.example.test/upvest/123",
      status: 200, contentType: "text/html", fetchedAt: "2026-10-14T10:00:00.000Z", company: "Upvest",
      role: "Senior Product Engineer", title: "Senior Product Engineer", description: "Build an investment API",
      body: "Build an investment API", source: "jobposting" as const } } };
  const created = await replica.createLead("immutable-original", normalized, {});
  const after = JSON.parse(replica.serialize());
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(after.rawDocument));
  const previous = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(before.rawDocument));
  try {
    const sources = Object.values(document.entities).filter(entity => entity.kind === "application_source");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.placement.parentId).toBe(created.cardId);
    if (sources[0]?.kind !== "application_source") throw new Error("Missing immutable source");
    expect(JSON.parse(sources[0].data)).toMatchObject({ applicationId: `${document.id}:${created.cardId}`,
      observation: { phase: "original", status: "available", company: "Upvest", title: "Senior Product Engineer", text: "Build an investment API" } });
    expect(document.entities[created.cardId].title).toBe("Wrong company label — Wrong role label");
    expect(Automerge.getChanges(previous, document)).toHaveLength(1);
    const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
    expect(await restored.createLead("immutable-original", normalized, {})).toEqual({ cardId: created.cardId, duplicate: true });
    expect(JSON.parse(restored.serialize()).rawDocument).toBe(after.rawDocument);
    const candidates = restored.candidates();
    const candidate = candidates.find(candidate => candidate.cardId === created.cardId)!;
    expect(candidate.sources).toHaveLength(1);
    expect(candidate).not.toHaveProperty("messageIds");
    const planned = await planApplicationMove({ messageId: "<source-rejection@example.test>", inReplyTo: null, references: [],
      from: "hiring@upvest.example", to: "owner@example.test", subject: "Upvest application update",
      text: "Your Senior Product Engineer application was declined", urls: [],
      date: new Date(Date.now() + 60_000).toUTCString(), confirmation: false, attachments: [] }, candidates,
      restored.bindingsForRuntime(), "rejection", async () => { throw new Error("The retained original must survive a page 404"); });
    expect(planned.kind).toBe("move");
    if (planned.kind !== "move") throw new Error(planned.reason);
    await restored.moveCard("source-rejection", planned.candidate.cardId, planned.columnId,
      planned.candidate.workflow ?? { columnId: planned.candidate.columnId });
    expect(restored.candidates().find(candidate => candidate.cardId === created.cardId)?.columnId).toBe(data.packet.bindings.columns.rejected);
  } finally { Automerge.free(previous); Automerge.free(document); }
});

it("Given v2 source authority, when activation definition or packet omits that exact contract, then no replica becomes executable", async () => {
  const data = await typedFixture(undefined, false, 2);
  const v1Definition = parseAutomationDefinition({ ...data.packet.definition!.payload, typeVersion: 1,
    permissions: automationTypes.find(type => type.version === 1)!.permissions });
  const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, v1Definition, data.owner.device.deviceId);
  await expect(AutomationReplica.activate({ ...data.packet, definition }, data.automation)).rejects.toThrow(/version|match/i);
  const untyped = { ...data.packet };
  delete untyped.definition;
  await expect(AutomationReplica.activate({ ...untyped, version: 1 }, data.automation)).rejects.toThrow(/version|contract/i);
});

it("Given a v1 automation and owner-captured original, when processing a rejection, then read original evidence and move without acquiring source-write rights", async () => {
  const data = await typedFixture();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const text = "Upvest is hiring a Senior Product Engineer";
  const result = await executeCommand(document, { kind: "createItemWithApplicationSource", id: "owner-application",
    parentId: data.packet.bindings.columns.lead, title: "Incorrect label", values: {
      [data.packet.bindings.fieldIds.company]: "Incorrect employer", [data.packet.bindings.fieldIds.role]: "Incorrect role",
    }, data: { kind: "application-source-observation", version: 1, recordId: "owner-original", workspaceId: data.packet.workspaceId,
      cardId: "owner-application", applicationId: `${data.packet.workspaceId}:owner-application`,
      observation: { phase: "original", origin: "website", status: "available", observedAt: "2026-10-14T10:00:00.000Z",
        jobUrl: "https://jobs.example.test/upvest/original", company: "Upvest", title: "Senior Product Engineer",
        text, extractorVersion: "fixture-v1", contentDigest: await blindHash(new TextEncoder().encode(text)) } } }, data.owner);
  if (!result.ok) throw new Error(result.error.message);
  data.packet.initial = await ownerSnapshot(result.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(result.value.newDoc);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const candidate = replica.candidates().find(value => value.cardId === "owner-application")!;
  expect(candidate.sources).toHaveLength(1);
  const plan = await planApplicationMove({ messageId: "<v1-rejection@example.test>", inReplyTo: null, references: [],
    from: "hiring@upvest.example", to: "owner@example.test", subject: "Application update",
    text: "Upvest declined your Senior Product Engineer application", urls: [], date: new Date(Date.now() + 60_000).toUTCString(),
    confirmation: false, attachments: [] }, [candidate], replica.bindingsForRuntime(), "rejection",
    async () => { throw new Error("Original lookup must not fetch the changed page"); });
  expect(plan.kind).toBe("move");
  if (plan.kind !== "move") throw new Error(plan.reason);
  await replica.moveCard("v1-original-rejection", candidate.cardId, plan.columnId, candidate.workflow!);
  expect(replica.candidates().find(value => value.cardId === candidate.cardId)?.columnId).toBe(data.packet.bindings.columns.rejected);
  expect(JSON.parse(replica.serialize()).grant.payload.automation.version).toBe(1);
});

it("Given an existing application When another run rediscovers its posting Then reuse its card without changing its stage", async () => {
  const data = await typedFixture(undefined, true, 2);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const lead = { company: "Example", role: "Backend Engineer", jobUrl: "https://careers.example.test/jobs/42?utm_source=first",
    source: { origin: "website" as const } };
  const original = await replica.createLead("discovery-first", lead, {});
  const candidate = replica.candidates().find(value => value.cardId === original.cardId)!;
  await replica.moveCard("application-advanced", original.cardId, data.packet.bindings.columns.interview,
    { columnId: candidate.columnId, ...(candidate.workflow ? { changedAt: candidate.workflow.changedAt } : {}) });
  expect(await replica.createLead("discovery-again", { ...lead, jobUrl: "https://careers.example.test/jobs/42?utm_source=second#apply" }, {}))
    .toEqual({ cardId: original.cardId, duplicate: true });
  expect(replica.candidates().find(value => value.cardId === original.cardId)?.columnId).toBe(data.packet.bindings.columns.interview);
  const other = await replica.createLead("different-role", { ...lead, jobUrl: "https://careers.example.test/jobs/43" }, {});
  expect(other.duplicate).toBe(false);
  expect(replica.candidates()).toHaveLength(2);
});

it("Given an active intake participant When publishing a summary Then retain one ordinary signed chat message across restore", async () => {
  const data = await typedFixture(undefined, true, 2);
  const uploads: BlindObject[] = [];
  const transport: ReplicaTransport = { ...capturedRuntimeTransport(), upload: async (access, object, requestId) => {
    uploads.push(structuredClone(object));
    const receipt = await signedReceipt(access, object, requestId);
    if (uploads.length === 1) throw new Error("Receipt response lost");
    return receipt;
  } };
  const replica = await AutomationReplica.activate({ ...data.packet, transport }, data.automation);
  const first = await replica.postSummary("run-1", "Found one Lead");
  await expect(replica.sync()).rejects.toThrow("Receipt response lost");
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, transport);
  await restored.sync();
  expect(await restored.postSummary("run-1", "Found one Lead")).toEqual(first);
  const snapshot = JSON.parse(restored.serialize());
  expect(snapshot.chat.messages).toHaveLength(1);
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).toEqual(uploads[0]);
  const delivered = JSON.parse(new TextDecoder().decode(await decryptBlindObject(uploads[1]!, data.packet.blind.scopeId, 1, data.key)));
  expect(delivered.chat.messages).toHaveLength(1);
  const { verifyChatRecord } = await import("../../../src/chat/records");
  const room = `${data.owner.identity.personId}:${data.packet.bindings.boardId}`;
  await expect(verifyChatRecord(snapshot.chat.messages[0], room, data.owner.identity.personId, data.packet.workspaceId)).resolves.toBeDefined();
  await expect(restored.postSummary("run-1", "Changed content")).rejects.toThrow(/different/i);
});

it("Given an owner-signed card discussion When the admitted replica is reopened Then read only current Leads without writing the board", async () => {
  const { owner, automation, packet } = await typedFixture(undefined, true, 2);
  const { boardId, columns } = packet.bindings;
  let document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(packet.initial.document));
  for (const [title, parentId] of [["Interested", columns.lead], ["Already applied", columns.applied!]]) {
    const added = await executeCommand(document, { kind: "createItem", parentId, title, body: "", values: {} }, owner);
    if (!added.ok) throw new Error(added.error.message);
    Automerge.free(document); document = added.value.newDoc;
  }
  const room = `${owner.identity.personId}:${boardId}`;
  const cards = Object.values(document.entities).filter(isItem);
  const messages = await Promise.all(cards.map(async card => {
    const payload = { kind: "chat-message", version: 2, workspaceId: room, personId: owner.identity.personId,
      deviceId: owner.device.deviceId, id: `${owner.device.deviceId}:${crypto.randomUUID()}`,
      createdAt: new Date().toISOString(), text: "Private comment", revision: 0,
      context: { references: [{ workspaceScope: room, boardId, itemId: card.id }], mentions: [] } };
    return { signed: await signEnvelope(owner.privateKeys.devicePrivateKey, payload, owner.device.deviceId),
      publicKey: owner.identity.publicKey, certificates: [owner.certificate],
      authority: { publicKey: owner.identity.publicKey, certificates: [owner.certificate] } };
  }));
  packet.initial = { ...await ownerSnapshot(document, owner, packet), chat: { version: 2, messages, profiles: [], typing: [] } };
  Automerge.free(document);

  const replica = await AutomationReplica.activate(packet, automation);
  const persisted = replica.serialize();
  const reopened = await AutomationReplica.restore(persisted, automation, async () => {});
  const context = await reopened.commentedLeads();
  expect(context).toMatchObject({ workspaceId: packet.workspaceId, ownerPersonId: owner.identity.personId,
    leads: [{ title: "Interested", cardId: cards.find(card => card.title === "Interested")!.id }] });
  expect(JSON.stringify(context)).not.toContain("Private comment");
  expect(reopened.serialize()).toBe(persisted);
});

it("Given v2 intake without captured page content, when authoring a lead, then labels do not invent original evidence", async () => {
  const data = await typedFixture(undefined, false, 2);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  await expect(replica.createLead("missing-source-context", { company: "Label", role: "Role" }, {})).rejects.toThrow(/source/i);
  const created = await replica.createLead("unavailable-source", { company: "Label", role: "Role",
    source: { origin: "website" } }, {});
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(JSON.parse(replica.serialize()).rawDocument));
  try {
    const source = Object.values(document.entities).find(entity => entity.kind === "application_source" && entity.placement.parentId === created.cardId);
    if (source?.kind !== "application_source") throw new Error("Missing original observation");
    const data = JSON.parse(source.data);
    expect(data.observation).toMatchObject({ phase: "original", status: "unavailable" });
    expect(data.observation).not.toHaveProperty("company");
    expect(data.observation).not.toHaveProperty("title");
    expect(data.observation).not.toHaveProperty("text");
  } finally { Automerge.free(document); }
});

async function ownerSnapshot(document: Automerge.Doc<WorkspaceDocumentV2>, owner: Awaited<ReturnType<typeof profileFromIdentitySeedForDevice>>,
  packet: AutomationActivationPacket) {
  const signed = await signEnvelope(owner.privateKeys.devicePrivateKey, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: packet.workspaceId,
    hashes: Automerge.getAllChanges(document).map(bytes => Automerge.decodeChange(bytes).hash),
    personId: owner.identity.personId, deviceId: owner.device.deviceId,
  }, owner.device.deviceId);
  return { document: encodeBlindBytes(Automerge.save(document)), chat: null,
    authorization: { version: 1 as const, records: [{ signed, publicKey: owner.identity.publicKey, certificates: [owner.certificate],
      ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }], authority: packet.initial.authorization.authority } };
}

it("Given an owner-signed type contract, when activated and restored, then only its registered event sources can execute", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  expect(replica.allowsSource("website")).toBe(true);
  expect(replica.allowsSource("email")).toBe(false);
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
  expect(restored.definitionForRuntime()).toMatchObject({ type: "job-intake", typeVersion: 1, parameters: { sources: ["website"] } });
  expect(restored.allowsSource("email")).toBe(false);
});

it.each([false, true])("Given a signed email scope renewal with rotated storage=%s, when reactivated, then retain the executor without re-encrypting uncertain pending bytes", async rotated => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const created = await replica.createLead("renewal-lead", { company: "Example GmbH", role: "Senior Engineer" }, {});
  const stored = JSON.parse(replica.serialize());
  const pendingPlaintext = new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: stored.workspaceId,
    document: stored.rawDocument, authorization: { version: 1, authority: stored.authority, records: stored.authorizations }, chat: stored.chat }));
  stored.pending = { hash: await blindHash(pendingPlaintext), object: await encryptBlindObject(stored.blind.scopeId,
    stored.blind.keyEpoch, decodeBlindBytes(stored.blind.contentKey), pendingPlaintext) };
  stored.blind.cursor = 17;
  stored.blind.lastUploaded = stored.pending.hash;
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument));
  const board = document.entities[data.packet.bindings.boardId];
  if (board.kind !== "board") throw new Error("Missing board");
  const bindings = { ...data.packet.bindings, columns: { ...data.packet.bindings.columns, applied: board.preset!.bindings["status.applied"]! } };
  const grant = await createAutomationWorkspaceGrant(data.owner, data.packet.workspaceId, data.automation.identity.personId,
    { ...data.packet.grant.payload.automation!, columns: bindings.columns });
  const payload = { ...data.packet.definition!.payload, parameters: { sources: ["website", "email"] as Array<"website" | "email"> },
    scope: { ...data.packet.definition!.payload.scope, grantId: grant.payload.grantId } };
  const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, payload, data.owner.device.deviceId);
  const changed = await executeCommand(document, { kind: "configureAutomation", definition: payload,
    approval: JSON.stringify({ definition, grant }) }, data.owner);
  if (!changed.ok) throw new Error(changed.error.message);
  const signed = await signEnvelope(data.owner.privateKeys.devicePrivateKey, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: data.packet.workspaceId,
    hashes: [changed.value.receipt.changeHash], personId: data.owner.identity.personId, deviceId: data.owner.device.deviceId,
  }, data.owner.device.deviceId);
  const blind = rotated ? { ...data.packet.blind, scopeId: "rotated-scope", keyEpoch: 2,
    contentKey: encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32))), cursor: 3 } : data.packet.blind;
  const packet = { ...data.packet, blind, grant, definition, bindings, initial: {
    ...data.packet.initial, document: encodeBlindBytes(Automerge.save(changed.value.newDoc)),
    authorization: { version: 1 as const, authority: stored.authority, records: [...stored.authorizations, {
      signed, publicKey: data.owner.identity.publicKey, certificates: [data.owner.certificate],
      ownerPublicKey: data.owner.identity.publicKey, ownerCertificates: [data.owner.certificate],
    }] },
  } };
  if (rotated) {
    const exactPrior = JSON.stringify(stored)
    const persist = vi.fn(async () => {})
    await expect(AutomationReplica.renew(JSON.stringify(stored), { ...packet, persist }, data.automation,
      "https://automation.example.test")).rejects.toThrow(/drain the exact pending upload/i)
    expect(persist).not.toHaveBeenCalled()
    expect(JSON.stringify(stored)).toBe(exactPrior)
    expect(stored.pending).toEqual(JSON.parse(exactPrior).pending)
    expect(await decryptBlindObject(stored.pending.object, stored.blind.scopeId, stored.blind.keyEpoch,
      decodeBlindBytes(stored.blind.contentKey))).toEqual(pendingPlaintext)
    Automerge.free(document); Automerge.free(changed.value.newDoc)
    return
  }
  const renewed = await AutomationReplica.renew(JSON.stringify(stored), packet, data.automation, "https://automation.example.test");
  const next = JSON.parse(renewed.serialize());
  expect(next.blind.cursor).toBe(stored.blind.cursor);
  expect(next.blind.lastUploaded).toBe(stored.pending.hash);
  expect(next.pending.hash).toBe(stored.pending.hash);
  expect(await decryptBlindObject(next.pending.object, blind.scopeId, blind.keyEpoch, decodeBlindBytes(blind.contentKey))).toEqual(pendingPlaintext);
  expect(renewed.allowsSource("email")).toBe(true);
  expect(await renewed.createLead("renewal-lead", { company: "Example GmbH", role: "Senior Engineer" }, {})).toEqual({ cardId: created.cardId, duplicate: true });
  Automerge.free(document); Automerge.free(changed.value.newDoc);
});

it("Given an expired participant, when its owner applies Mesh membership, then move the original card and retain the result across replay", async () => {
  const data = await typedFixture(undefined, true);
  const prior = await AutomationReplica.activate(data.packet, data.automation);
  const original = await prior.createLead("known-lead", { company: "Example", role: "Backend Engineer" }, {});
  const stored = JSON.parse(prior.serialize());
  const pendingBytes = new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: stored.workspaceId,
    document: stored.rawDocument, authorization: { version: 1, authority: stored.authority, records: stored.authorizations },
    chat: stored.chat }));
  stored.pending = { hash: await blindHash(pendingBytes), object: await encryptBlindObject(stored.blind.scopeId,
    stored.blind.keyEpoch, decodeBlindBytes(stored.blind.contentKey), pendingBytes) };
  const priorScope = data.packet.grant.payload.automation!;
  const expiresAt = "expiresAt" in priorScope ? priorScope.expiresAt : 0;
  const claim = data.packet.definition!.payload;
  const grant = await createAutomationMembershipGrant(data.owner, {
    workspaceId: data.packet.workspaceId, personId: data.automation.identity.personId,
    scope: { version: priorScope.version, boardId: priorScope.boardId, fieldIds: priorScope.fieldIds, columns: priorScope.columns,
      membership: { version: 1, definitionId: claim.id } },
  });
  const payload = { ...claim, scope: { ...claim.scope, grantId: grant.payload.grantId } };
  const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, payload, data.owner.device.deviceId);
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const changed = await executeCommand(document, { kind: "configureAutomation", definition: payload,
    approval: JSON.stringify({ definition, grant }) }, data.owner);
  if (!changed.ok) throw new Error(changed.error.message);
  const initial = await ownerSnapshot(changed.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(changed.value.newDoc);
  const peer = await createPeerAdvertisement(data.owner, data.packet.workspaceId, "owner-mesh-endpoint");
  const mesh = { version: 1 as const, secret: crypto.randomUUID(), routes: [{ peer, relayUrl: "https://relay.example.test" }] };
  const sent: string[] = [];
  const transport = capturedRuntimeTransport();
  transport.inventory = async () => { throw new Error("Recovered Mesh participant attempted Rusty storage"); };
  let available = true;
  const secondDevice = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(7), "Owner", new Uint8Array(32).fill(11));
  const olderOwner = { ...initial.authorization.authority.currentOwner, certificates: [secondDevice.certificate] };
  let useOlderOwnerEvidence = false;
  transport.mesh = async (input, store, action) => {
    if (!available) throw new Error("Peer is offline");
    expect(input.grant).toEqual(grant);
    const authority = useOlderOwnerEvidence ? { ...input.authority, currentOwner: olderOwner } : input.authority;
    return action({ authority, async publish() {
      sent.push(await blindHash(await store.read()));
      return { kind: "mesh-workspace-delivery", peerDeviceId: data.owner.device.deviceId, snapshotHash: sent.at(-1)! };
    } });
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(expiresAt + 1);
  try {
    const { blind: _previousTransport, ...packet } = data.packet;
    const previous = JSON.stringify(stored);
    const upgraded = await AutomationReplica.renew(previous, { ...packet, mesh, initial, definition, grant, transport },
      data.automation, "https://automation.example.test");
    expect(JSON.parse(upgraded.serialize()).pending.object).toEqual(stored.pending.object);
    const column = data.packet.bindings.columns.applied!;
    const expected = upgraded.candidates().find(card => card.cardId === original.cardId)!.workflow!;
    await expect(upgraded.moveCard("applied-email", original.cardId, column, expected)).resolves.toEqual({ cardId: original.cardId, duplicate: false });
    await upgraded.sync();
    expect(JSON.parse(upgraded.serialize()).pending).toBeUndefined();
    const damaged = JSON.parse(upgraded.serialize());
    damaged.authority.currentOwner = olderOwner;
    const checkpoint = await recoverFixtureAdmission(damaged, data.automation, transport);
    const repaired: string[] = [];
    const reopened = await AutomationReplica.restore(checkpoint, data.automation, async next => { repaired.push(next); }, transport);
    expect(repaired).toHaveLength(1);
    expect(JSON.parse(repaired[0]!).authority.currentOwner.certificates).toContainEqual(data.owner.certificate);
    expect(reopened.candidates()).toMatchObject([{ cardId: original.cardId, columnId: column }]);
    useOlderOwnerEvidence = true;
    await reopened.sync();
    expect(JSON.parse(reopened.serialize()).authority.currentOwner.certificates).toContainEqual(data.owner.certificate);
    useOlderOwnerEvidence = false;
    const restored = await AutomationReplica.restore(upgraded.serialize(), data.automation, async () => {}, transport);
    await expect(restored.moveCard("applied-email", original.cardId, column, expected)).resolves.toEqual({ cardId: original.cardId, duplicate: true });
    expect(restored.candidates()).toMatchObject([{ cardId: original.cardId, columnId: column }]);
    await restored.sync();
    expect(new Set(sent).size).toBe(1);
    available = false;
    await expect(restored.createLead("offline-lead", { company: "Queued", role: "Backend Engineer" }, {}))
      .rejects.toThrow("Current Mesh workspace authority is unavailable");
  } finally { vi.useRealTimers(); }
});

it("Given an expired participant, when standing access replaces its contract, then the same executor can renew and attest a write while the owner is offline", async () => {
  const data = await typedFixture();
  const prior = await AutomationReplica.activate(data.packet, data.automation);
  const original = await prior.createLead("legacy-event", { company: "Existing company", role: "Existing role" }, {});
  const stored = prior.serialize();
  const signer = await receiptSigner();
  const actor = data.automation;
  const view = await createLocalRootIdentityAuthorityView(actor, { certificates: [actor.certificate], revocations: [] },
    emptyIdentityProfileState(actor.identity.personId));
  const { expiresAt, ...boardScope } = data.packet.grant.payload.automation!;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(expiresAt + 1);
  try {
    const grant = await createStandingAutomationWorkspaceGrant(data.owner, {
      workspaceId: data.packet.workspaceId, personId: actor.identity.personId,
      scope: { ...boardScope, service: { version: 1, definitionId: data.packet.definition!.payload.id, issuerKeyId: signer.serviceId } },
    });
    const definitionPayload = { ...data.packet.definition!.payload,
      scope: { ...data.packet.definition!.payload.scope, grantId: grant.payload.grantId } };
    const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, definitionPayload, data.owner.device.deviceId);
    const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
    const configured = await executeCommand(document, { kind: "configureAutomation", definition: definitionPayload,
      approval: JSON.stringify({ definition, grant }) }, data.owner);
    if (!configured.ok) throw new Error(configured.error.message);
    const initial = await ownerSnapshot(configured.value.newDoc, data.owner, data.packet);
    Automerge.free(document);
    Automerge.free(configured.value.newDoc);
    const blind = { ...data.packet.blind, readToken: "", writeToken: "" };
    const issued: Array<{ expiresAt: number; operation?: { kind: string; signature: string } }> = [];
    let issueStatus = 200;
    vi.stubGlobal("fetch", async (target: string, init: RequestInit) => {
      const url = new URL(target);
      if (url.origin !== blind.origin) throw new Error("Unexpected runtime target");
      if (url.pathname === `/v2/identity/authority/${actor.identity.personId}/status`) {
        const requestHash = await blindHash(new TextEncoder().encode(canonicalizeJson({ method: "GET", path: url.pathname + url.search })));
        return Response.json({ status: await signEnvelope(signer.pair.privateKey, { kind: "rusty-identity-authority-status", version: 1,
          serviceId: signer.serviceId, origin: blind.origin, personId: actor.identity.personId,
          requestNonce: url.searchParams.get("nonce"), requestHash, issuedAt: Date.now(), state: "ready", view,
          enforcement: { mode: "additive", epoch: 0 } }, signer.serviceId, "RUSTY/2") });
      }
      if (url.pathname !== `/v2/scopes/${blind.scopeId}/credentials` || init.method !== "POST") {
        throw new Error("Unexpected automation request");
      }
      expect(new Headers(init.headers).get("x-rusty-identity-proof")).toBeTruthy();
      if (issueStatus !== 200) return Response.json({}, { status: issueStatus });
      const operation = init.body ? JSON.parse(String(init.body)).operation : undefined;
      const evidence = await signEnvelope(signer.pair.privateKey, { kind: "automation-service-credential", version: 1,
        grantId: grant.payload.grantId, approvalSignature: grant.signature, deviceId: actor.device.deviceId,
        scopeId: blind.scopeId, authorityRevision: 2, issuedAt: Date.now(), expiresAt: Date.now() + 300_000,
        ...(operation ? { operation } : {}) }, signer.serviceId, "MESH-AUTOMATION-SERVICE/1");
      issued.push(evidence.payload);
      return Response.json({ credential: `ac1.${encodeBlindBytes(new TextEncoder().encode(JSON.stringify(evidence)))}` });
    });
    await expect(AutomationReplica.restore(stored, actor, async () => {})).rejects.toThrow(/expired/i);
    const transport = capturedRuntimeTransport();
    const fullAdmission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission");
    const upgraded = await AutomationReplica.renew(stored, { ...data.packet, blind, grant, definition, initial, transport }, actor,
      "https://automation.example.test").finally(() => {
      const calls = fullAdmission.mock.calls.length;
      fullAdmission.mockRestore();
      expect(calls).toBe(0);
    });
    const upgradedState = upgraded.serialize();
    expect(JSON.parse(upgradedState).grant.payload).toMatchObject({ personId: actor.identity.personId, grantId: grant.payload.grantId });
    expect(upgradedState).not.toContain("ac1.");
    const active = await AutomationReplica.restore(upgradedState, actor, async () => {}, transport);
    const firstExpiry = issued.at(-1)!.expiresAt;
    vi.setSystemTime(firstExpiry + 1);
    await active.sync();
    const { cardId } = await active.createLead("standing-participant-lead", { company: "Example GmbH", role: "Engineer" }, {});
    const proof = JSON.parse(active.serialize()).authorizations.find((record: { automationOperation?: unknown }) => record.automationOperation);
    expect(active.candidates().map(candidate => candidate.cardId)).toContain(cardId);
    expect(issued.some(credential => !credential.operation && credential.expiresAt > firstExpiry)).toBe(true);
    expect(issued.at(-1)?.operation).toEqual({ kind: "workspace-changes", signature: proof.signed.signature });
    await expect(active.createLead("legacy-event", { company: "Existing company", role: "Existing role" }, {}))
      .resolves.toEqual({ cardId: original.cardId, duplicate: true });
    const summary = await active.postSummary("run-summary", "Run finished");
    const message = JSON.parse(active.serialize()).chat.messages.find((record: { signed: { payload: { id: string } } }) =>
      record.signed.payload.id === summary.messageId);
    expect(issued.at(-1)?.operation).toEqual({ kind: "chat-message", signature: message.signed.signature });
    issueStatus = 503;
    await expect(active.sync()).rejects.toMatchObject({ state: "unavailable" });
    expect(() => active.candidates()).toThrow(/authorize/i);
    issueStatus = 200;
    await expect(active.sync()).resolves.toBeUndefined();
    issueStatus = 403;
    await expect(active.sync()).rejects.toMatchObject({ state: "denied" });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("Given an expired but intact prior grant and a fresh owner renewal, When renewing, Then retain paused controls and durable event state", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  await replica.createLead("expired-renewal-event", { company: "Example GmbH", role: "Engineer" }, { retained: true });
  const stored = JSON.parse(replica.serialize());
  const pendingPlaintext = new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: stored.workspaceId,
    document: stored.rawDocument, authorization: { version: 1, authority: stored.authority, records: stored.authorizations }, chat: stored.chat }));
  stored.pending = { hash: await blindHash(pendingPlaintext), object: await encryptBlindObject(stored.blind.scopeId,
    stored.blind.keyEpoch, decodeBlindBytes(stored.blind.contentKey), pendingPlaintext) };
  stored.blind.cursor = 17;
  stored.blind.lastUploaded = stored.pending.hash;
  const applied = structuredClone(stored.applied);
  const previousExpiry = data.packet.grant.payload.automation!.expiresAt;
  vi.useFakeTimers();
  vi.setSystemTime(previousExpiry + 1);
  let currentDoc: Automerge.Doc<WorkspaceDocumentV2> | undefined;
  let configuredDoc: Automerge.Doc<WorkspaceDocumentV2> | undefined;
  try {
    await expect(AutomationReplica.restore(JSON.stringify(stored), data.automation, async () => {})).rejects.toThrow(/expired/i);

    const originalDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument));
    const grant = await createAutomationWorkspaceGrant(data.owner, data.packet.workspaceId, data.automation.identity.personId,
      { ...data.packet.grant.payload.automation!, expiresAt: Date.now() + 60 * 60_000 });
    const definitionPayload = { ...data.packet.definition!.payload,
      scope: { ...data.packet.definition!.payload.scope, grantId: grant.payload.grantId } };
    const definition = await signEnvelope(data.owner.privateKeys.devicePrivateKey, definitionPayload, data.owner.device.deviceId);
    const configured = await executeCommand(originalDocument, { kind: "configureAutomation", definition: definitionPayload,
      approval: JSON.stringify({ definition, grant }) }, data.owner);
    if (!configured.ok) throw new Error(configured.error.message);
    currentDoc = configured.value.newDoc;
    Automerge.free(originalDocument);
    const paused = await executeCommand(currentDoc, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state: "paused" }, data.owner);
    if (!paused.ok) throw new Error(paused.error.message);
    configuredDoc = paused.value.newDoc;
    Automerge.free(currentDoc);
    currentDoc = undefined;
    const packet = { ...data.packet, grant, definition, initial: await ownerSnapshot(configuredDoc, data.owner, data.packet) };
    const renewed = await AutomationReplica.renew(JSON.stringify(stored), packet, data.automation, "https://automation.example.test");
    expect(renewed.controlForRuntime().state).toBe("paused");
    const next = JSON.parse(renewed.serialize());
    expect(next.applied).toEqual(applied);
    expect(next.pending.hash).toBe(stored.pending.hash);
    expect(next.pending.object).toEqual(stored.pending.object);
    expect(next.pending.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(next.pending.bytes).toBe(pendingPlaintext.byteLength);
    expect(next.blind.cursor).toBe(stored.blind.cursor);
    expect(next.blind.lastUploaded).toBe(stored.pending.hash);
    const restoredRenewal = await AutomationReplica.restore(renewed.serialize(), data.automation, async () => {});
    const restoredPending = JSON.parse(restoredRenewal.serialize()).pending;
    expect(restoredPending).toMatchObject({ hash: next.pending.hash, requestId: next.pending.requestId, bytes: next.pending.bytes,
      object: next.pending.object });

    const invalidPrior = structuredClone(stored);
    const firstSignatureChar = invalidPrior.grant.signature[0] === "X" ? "Y" : "X";
    invalidPrior.grant.signature = `${firstSignatureChar}${invalidPrior.grant.signature.slice(1)}`;
    await expect(AutomationReplica.renew(JSON.stringify(invalidPrior), packet, data.automation,
      "https://automation.example.test")).rejects.toThrow(/checkpoint requires recovery/i);
  } finally {
    if (currentDoc) Automerge.free(currentDoc);
    if (configuredDoc) Automerge.free(configuredDoc);
    vi.useRealTimers();
  }
});

it("Given a legacy v1 executor with durable history, When its Owner explicitly adopts the typed contract, Then preserve its history and exact pending upload", async () => {
  const legacyData = await fixture();
  const legacy = await AutomationReplica.activate(legacyData.packet, legacyData.automation);
  const lead = await legacy.createLead("adopted-lead-event", { company: "Example GmbH", role: "Engineer" }, { source: "retained" });
  const prior = JSON.parse(legacy.serialize());
  const pendingBytes = new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: prior.workspaceId,
    document: prior.rawDocument, authorization: { version: 1, authority: prior.authority, records: prior.authorizations }, chat: prior.chat }));
  const pendingObject = await encryptBlindObject(prior.blind.scopeId, prior.blind.keyEpoch,
    decodeBlindBytes(prior.blind.contentKey), pendingBytes);
  prior.pending = { requestId: crypto.randomUUID(), hash: await blindHash(pendingBytes), bytes: pendingBytes.byteLength, object: pendingObject };
  prior.blind.cursor = 23;
  prior.blind.lastUploaded = prior.pending.hash;
  const grant = await createAutomationWorkspaceGrant(legacyData.owner, legacyData.packet.workspaceId,
    legacyData.automation.identity.personId, { ...legacyData.packet.grant.payload.automation!, version: 2 });
  const definitionPayload = parseAutomationDefinition({ kind: "automation-definition", version: 1, id: "typed-intake",
    name: "Job intake", type: "job-intake", typeVersion: 2, parameters: { sources: ["website"] },
    permissions: [...automationTypes.find(type => type.version === 2)!.permissions],
    scope: { workspaceId: legacyData.packet.workspaceId, boardId: legacyData.packet.bindings.boardId, grantId: grant.payload.grantId } });
  const definition = await signEnvelope(legacyData.owner.privateKeys.devicePrivateKey, definitionPayload,
    legacyData.owner.device.deviceId);
  const adoptionDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(legacyData.packet.initial.document));
  const configured = await executeCommand(adoptionDocument, { kind: "createAutomation", definition: definitionPayload,
    approval: JSON.stringify({ definition, grant }),
    executor: { origin: "https://automation.example.test", personId: legacyData.automation.identity.personId } }, legacyData.owner);
  if (!configured.ok) throw new Error(configured.error.message);
  const newPacket: AutomationActivationPacket = { ...legacyData.packet, version: 2, grant, definition,
    initial: await ownerSnapshot(configured.value.newDoc, legacyData.owner, legacyData.packet) };
  Automerge.free(adoptionDocument);
  Automerge.free(configured.value.newDoc);
  const adoptLegacy = (AutomationReplica as unknown as { adoptLegacy(serialized: string, packet: AutomationActivationPacket,
    profile: typeof legacyData.automation, origin: string): Promise<AutomationReplica> }).adoptLegacy;

  const exactPrior = JSON.stringify(prior)
  const rotatedPacket = { ...newPacket, blind: rotatedStorageCredentials(prior.blind) }
  const persist = vi.fn(async () => {})
  await expect(adoptLegacy(JSON.stringify(prior), { ...rotatedPacket, persist }, legacyData.automation,
    "https://automation.example.test")).rejects.toThrow(/drain the exact pending upload/i)
  expect(persist).not.toHaveBeenCalled()
  expect(JSON.stringify(prior)).toBe(exactPrior)
  expect(await decryptBlindObject(prior.pending.object, prior.blind.scopeId, prior.blind.keyEpoch,
    decodeBlindBytes(prior.blind.contentKey))).toEqual(pendingBytes)

  const adopted = await adoptLegacy(JSON.stringify(prior), newPacket, legacyData.automation, "https://automation.example.test");
  const next = JSON.parse(adopted.serialize());
  expect(next.applied).toEqual(prior.applied);
  expect(next.applied["adopted-lead-event"]).toMatchObject({ kind: "lead", cardId: lead.cardId });
  expect(next.pending).toEqual(prior.pending);
  expect(next.blind).toMatchObject({ cursor: 23, lastUploaded: prior.pending.hash });
  expect(next.rawDocument).not.toBe(prior.rawDocument);
  expect(adopted.allowsSource("website")).toBe(true);
  expect(await adopted.createLead("adopted-lead-event", { company: "Example GmbH", role: "Engineer" }, {}))
    .toEqual({ cardId: lead.cardId, duplicate: true });

  await expect(AutomationReplica.renew(JSON.stringify(prior), newPacket, legacyData.automation,
    "https://automation.example.test")).rejects.toThrow(/preserve|contract|definition|executor/i);
  await expect(adoptLegacy(adopted.serialize(), newPacket, legacyData.automation,
    "https://automation.example.test")).rejects.toThrow(/legacy|version|adopt/i);

  const deletedDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(newPacket.initial.document));
  const deletedChange = await executeCommand(deletedDocument, { kind: "setAutomationState",
    automationId: automationEntityId("typed-intake"), state: "deleted" }, legacyData.owner);
  if (!deletedChange.ok) throw new Error(deletedChange.error.message);
  const deletedPacket = { ...newPacket, initial: await ownerSnapshot(deletedChange.value.newDoc,
    legacyData.owner, newPacket) };
  const deletedReplica = await AutomationReplica.activate(deletedPacket, legacyData.automation);
  await expect(adoptLegacy(deletedReplica.serialize(), deletedPacket, legacyData.automation,
    "https://automation.example.test")).rejects.toThrow(/untyped|legacy adoption/i);
  await expect(AutomationReplica.renew(deletedReplica.serialize(), deletedPacket, legacyData.automation,
    "https://automation.example.test")).rejects.toThrow();
  expect(deletedReplica.controlForRuntime().state).toBe("deleted");
  Automerge.free(deletedDocument);
  Automerge.free(deletedChange.value.newDoc);
});

it("Given an executor profile whose device key does not match its certificate, When it authors a lead, Then leave document and dedup state unchanged", async () => {
  const data = await typedFixture(undefined, false, 2);
  const wrongProfile = { ...data.automation,
    privateKeys: { ...data.automation.privateKeys, devicePrivateKey: data.owner.privateKeys.devicePrivateKey } };
  const replica = await AutomationReplica.activate(data.packet, wrongProfile);
  const before = replica.serialize();
  const persistedCount = data.persisted.length;
  await expect(replica.createLead("wrong-device-private-key", { company: "Example GmbH", role: "Engineer",
    source: { origin: "website" } }, {})).rejects.toThrow();
  expect(replica.serialize()).toBe(before);
  expect(data.persisted).toHaveLength(persistedCount);
});

it("Given an admission seal from an older deployment, when the owner explicitly recovers it, then later management reads do not replay", async () => {
  const { packet, automation, owner } = await typedFixture();
  const original = await AutomationReplica.activate(packet, automation);
  const legacy = JSON.parse(original.serialize());
  legacy.admissionCache = await signEnvelope(automation.privateKeys.devicePrivateKey, {
    kind: "automation-admission-checkpoint", version: 1, inputHash: "A".repeat(43),
    classification: { decisions: legacy.admissionCache.payload.classification.decisions },
  }, automation.device.deviceId);
  const persisted = vi.fn<(state: string) => Promise<void>>(async () => {});
  const fullAdmission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission");
  try {
    await expect(AutomationReplica.inspectForManagement(JSON.stringify(legacy), automation, persisted)).rejects.toThrow(/checkpoint requires recovery/);
    expect(fullAdmission).not.toHaveBeenCalled();
    const requester = { workspaceId: packet.workspaceId, personId: owner.identity.personId };
    await AutomationReplica.recoverAutomationAdmissionCheckpoint(JSON.stringify(legacy), automation, persisted,
      async inspector => inspector.assertOwner({ ...owner.identity, certificates: [owner.certificate] }, owner.device.deviceId), requester);
    expect(fullAdmission).toHaveBeenCalledTimes(1);
    expect(persisted).toHaveBeenCalledTimes(1);
    const upgraded = persisted.mock.calls[0]![0];
    expect(JSON.parse(upgraded).admissionCache.payload.version).toBe(2);
    fullAdmission.mockClear();
    persisted.mockClear();
    await AutomationReplica.inspectForManagement(upgraded, automation, persisted);
    expect(fullAdmission).not.toHaveBeenCalled();
    expect(persisted).not.toHaveBeenCalled();
  } finally { fullAdmission.mockRestore(); }
});

it("Given intact expired management history, When inspecting it, Then authorize the current owner and pull without publishing", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const serialized = replica.serialize();
  const captured = JSON.parse(serialized);
  const priorExpiry = data.packet.grant.payload.automation!.expiresAt;
  const remoteObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial })));
  const remoteId = await blindObjectId(remoteObject);
  const inventory = vi.fn(async (_access: unknown, after: number) => after < 1
    ? { objects: [{ objectId: remoteId, sequence: 1 }], cursor: 1, hasMore: false }
    : { objects: [], cursor: after, hasMore: false });
  const download = vi.fn(async () => remoteObject);
  const upload = vi.fn(async () => { throw new Error("Management inspection must never upload"); });
  const transport = { inventory, download, upload } as unknown as ReplicaTransport;
  const persist = vi.fn<(value: string) => Promise<void>>(async () => {});
  vi.useFakeTimers();
  vi.setSystemTime(priorExpiry + 1);
  try {
    await expect(AutomationReplica.restore(serialized, data.automation, persist, transport)).rejects.toThrow(/expired/i);
    expect(captured.admissionCache).toBeDefined();
    const fullAdmission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission");
    const inspector = await AutomationReplica.inspectForManagement(serialized, data.automation, persist, transport)
      .finally(() => {
        const calls = fullAdmission.mock.calls.length;
        fullAdmission.mockRestore();
        expect(calls).toBe(0);
      });
    inspector.assertOwner({ personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
      certificates: [data.owner.certificate] }, data.owner.device.deviceId);
    expect(inspector.describe("https://automation.example.test", data.packet.workspaceId, "typed-intake"))
      .toMatchObject({ workspaceId: data.packet.workspaceId, boardId: data.packet.bindings.boardId,
        definitionId: "typed-intake", executorPersonId: data.automation.identity.personId,
        grantId: data.packet.grant.payload.grantId, expiresAt: priorExpiry });
    const writesBeforeRejectedPull = persist.mock.calls.length;
    await expect(inspector.pull(async () => { throw new Error("Identity changed"); })).rejects.toThrow("Identity changed");
    expect(inventory).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledTimes(writesBeforeRejectedPull);
    expect(inspector.serialize()).toBe(serialized);

    await inspector.pull(async () => {});
    expect(inventory).toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith(expect.anything(), remoteId);
    expect(upload).not.toHaveBeenCalled();

    const invalid = structuredClone(captured);
    const firstSignatureChar = invalid.grant.signature[0] === "X" ? "Y" : "X";
    invalid.grant.signature = `${firstSignatureChar}${invalid.grant.signature.slice(1)}`;
    await expect(AutomationReplica.inspectForManagement(JSON.stringify(invalid), data.automation, persist, transport))
      .rejects.toThrow(/checkpoint requires recovery/i);
  } finally { vi.useRealTimers(); }
});

it("Given an untyped v1 replica, When inspecting it for management, Then expose only read-only ports and require adoption", async () => {
  const data = await fixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const inspector = await AutomationReplica.inspectForManagement(replica.serialize(), data.automation, async () => {});
  expect(inspector.describe("https://automation.example.test", data.packet.workspaceId, "typed-intake"))
    .toMatchObject({ workspaceId: data.packet.workspaceId, boardId: data.packet.bindings.boardId,
      definitionId: null, executorPersonId: data.automation.identity.personId, adoptionRequired: true });
  expect(inspector).toMatchObject({ pull: expect.any(Function), assertOwner: expect.any(Function),
    describe: expect.any(Function), serialize: expect.any(Function) });
  expect(inspector).not.toHaveProperty("createLead");
  expect(inspector).not.toHaveProperty("sync");
  expect(inspector).not.toHaveProperty("moveCard");
  expect(() => inspector.assertOwner({ personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
    certificates: [data.owner.certificate] }, data.owner.device.deviceId)).not.toThrow();
});

async function pendingManagementFixture() {
  const data = await typedFixture()
  const losingTransport: ReplicaTransport = {
    inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("No pending-upload download expected") },
    upload: async () => { throw new Error("Pending upload reply lost") },
  }
  const replica = await AutomationReplica.activate({ ...data.packet, transport: losingTransport }, data.automation)
  await expect(replica.sync()).rejects.toThrow("Pending upload reply lost")
  const pending = JSON.parse(replica.serialize()).pending
  expect(pending).toBeDefined()
  await replica.createLead("newer-local-after-pending", { company: "Acme", role: "Engineer", source: { origin: "website" } }, {})
  const serialized = replica.serialize()
  const before = JSON.parse(serialized)
  const inventory = vi.fn(async (_access: unknown, after: number) => ({ objects: [], cursor: after, hasMore: false }))
  const download = vi.fn(async () => { throw new Error("Management drain must not download") })
  const upload = vi.fn(async (access: Parameters<ReplicaTransport["upload"]>[0], object: Parameters<ReplicaTransport["upload"]>[1], requestId?: string) =>
    signedReceipt(access, object, requestId))
  const transport = { inventory, download, upload } as unknown as ReplicaTransport
  const persist = vi.fn<(value: string) => Promise<void>>(async () => {})
  const expiry = data.packet.grant.payload.automation!.expiresAt
  vi.useFakeTimers()
  vi.setSystemTime(expiry + 1)
  const inspector = await AutomationReplica.inspectForManagement(serialized, data.automation, persist, transport)
  const owner = { personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
    certificates: [data.owner.certificate] }
  return { data, inspector, owner, pending, before, inventory, download, upload, persist }
}

it("Given a saved upload fenced by a newer Rusty checkpoint, when sync retries, then it refreshes inventory before preparing a replacement", async () => {
  const data = await fixture();
  let checkpointAvailable = false;
  let checkpointObject: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const observedSequences: number[] = [];
  let uploadCount = 0;
  const transport: ReplicaTransport = {
    inventory: async (_access, after) => checkpointAvailable && after < 7
      ? { objects: [{ objectId: await blindObjectId(checkpointObject!), sequence: 7 }], cursor: 7, hasMore: false }
      : { objects: [], cursor: after, hasMore: false },
    download: async (_access, objectId) => {
      if (!checkpointObject || objectId !== await blindObjectId(checkpointObject)) throw new Error("Checkpoint object is missing");
      return checkpointObject;
    },
    upload: async (access, object, requestId, observedSequence = 0) => {
      uploadCount += 1;
      observedSequences.push(observedSequence);
      if (uploadCount === 1) throw new Error("Original upload reply was lost");
      if (uploadCount === 2) throw Object.assign(new Error("checkpoint generation required; refresh storage inventory before uploading new objects"),
        { code: "checkpoint_generation_required", status: 409 });
      return signedReceipt(access, object, requestId);
    },
  };
  const replica = await AutomationReplica.activate({ ...data.packet, transport }, data.automation);
  await replica.createLead("checkpoint-retry", { company: "Acme", role: "Engineer" }, {});
  await expect(replica.sync()).rejects.toThrow("Original upload reply was lost");
  const checkpoint = { version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial };
  checkpointObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify(checkpoint)));
  checkpointAvailable = true;

  await expect(replica.sync()).resolves.toBeUndefined();
  expect(observedSequences).toEqual([0, 0, 7]);
  expect(JSON.parse(replica.serialize()).pending).toBeUndefined();
});

it("Given a checkpoint commits after Worker inventory, when a fresh upload is rejected, then admit its snapshot before retrying", async () => {
  const data = await fixture();
  let checkpointAvailable = false;
  let checkpointObject: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const observedSequences: number[] = [];
  const transport: ReplicaTransport = {
    inventory: async (_access, after) => checkpointAvailable && after < 7
      ? { objects: [{ objectId: await blindObjectId(checkpointObject!), sequence: 7 }], cursor: 7, hasMore: false }
      : { objects: [], cursor: after, hasMore: false },
    download: async (_access, objectId) => {
      if (!checkpointObject || objectId !== await blindObjectId(checkpointObject)) throw new Error("Checkpoint object is missing");
      return checkpointObject;
    },
    upload: async (access, object, requestId, observedSequence = 0) => {
      observedSequences.push(observedSequence);
      if (!checkpointAvailable) checkpointAvailable = true;
      if (observedSequence < 7) throw Object.assign(new Error("checkpoint generation required; refresh storage inventory before uploading new objects"),
        { code: "checkpoint_generation_required", status: 409 });
      return signedReceipt(access, object, requestId);
    },
  };
  const checkpoint = { version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial };
  checkpointObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify(checkpoint)));
  const replica = await AutomationReplica.activate({ ...data.packet, transport }, data.automation);
  await replica.createLead("checkpoint-race", { company: "Acme", role: "Engineer" }, {});

  await expect(replica.sync()).resolves.toBeUndefined();

  expect(observedSequences).toEqual([0, 7]);
  const completed = JSON.parse(replica.serialize());
  expect(completed.blind.cursor).toBe(7);
  expect(completed).not.toHaveProperty("pending");
});

it("Given checkpoint refresh fails after a rejected fresh upload, when a restored Worker retries, then preserve exact outbox until admission", async () => {
  const data = await fixture();
  let checkpointAvailable = false;
  let refreshUnavailable = false;
  let checkpointObject: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const requests: Array<{ object: unknown; requestId: string; observedSequence: number }> = [];
  const transport: ReplicaTransport = {
    inventory: async (_access, after) => {
      if (refreshUnavailable) throw new Error("Inventory unavailable during checkpoint refresh");
      return checkpointAvailable && after < 7
        ? { objects: [{ objectId: await blindObjectId(checkpointObject!), sequence: 7 }], cursor: 7, hasMore: false }
        : { objects: [], cursor: after, hasMore: false };
    },
    download: async (_access, objectId) => {
      if (!checkpointObject || objectId !== await blindObjectId(checkpointObject)) throw new Error("Checkpoint object is missing");
      return checkpointObject;
    },
    upload: async (access, object, requestId, observedSequence = 0) => {
      requests.push({ object: structuredClone(object), requestId: requestId!, observedSequence });
      if (observedSequence < 7) {
        checkpointAvailable = true;
        if (requests.length === 1) refreshUnavailable = true;
        throw Object.assign(new Error("checkpoint generation required; refresh storage inventory before uploading new objects"),
          { code: "checkpoint_generation_required", status: 409 });
      }
      return signedReceipt(access, object, requestId);
    },
  };
  const checkpoint = { version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial };
  checkpointObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify(checkpoint)));
  const replica = await AutomationReplica.activate({ ...data.packet, transport }, data.automation);
  await replica.createLead("checkpoint-refresh-restart", { company: "Acme", role: "Engineer" }, {});

  await expect(replica.sync()).rejects.toThrow("Inventory unavailable during checkpoint refresh");
  const saved = JSON.parse(replica.serialize()).pending;
  expect(saved).toBeDefined();
  expect(saved).toMatchObject({ object: requests[0]!.object, requestId: requests[0]!.requestId, observedSequence: 0 });

  refreshUnavailable = false;
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, transport);
  await expect(restored.sync()).resolves.toBeUndefined();

  expect(requests.slice(0, 2).map(({ object, requestId, observedSequence }) => ({ object, requestId, observedSequence })))
    .toEqual([requests[0], requests[0]]);
  expect(requests[2]!.observedSequence).toBe(7);
  expect(requests[2]!.requestId).not.toBe(requests[0]!.requestId);
  const completed = JSON.parse(restored.serialize());
  expect(completed.blind.cursor).toBe(7);
  expect(completed).not.toHaveProperty("pending");
});

it("Given expired management history with newer local content and a saved upload, When Owner drains pending, Then retry exact ciphertext without pulling or capturing", async () => {
  const f = await pendingManagementFixture()
  const guard = vi.fn(async () => f.inspector.assertOwner(f.owner, f.data.owner.device.deviceId))
  try {
    await f.inspector.drainPending(guard)

    expect(guard).toHaveBeenCalled()
    expect(f.upload).toHaveBeenCalledTimes(1)
    expect(f.upload.mock.calls[0]![1]).toEqual(f.pending.object)
    expect(f.upload.mock.calls[0]![2]).toBe(f.pending.requestId)
    expect(f.inventory).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
    const after = JSON.parse(f.inspector.serialize())
    expect(after.pending).toBeUndefined()
    expect(after.rawDocument).toBe(f.before.rawDocument)
    expect(after.applied).toEqual(f.before.applied)
    expect(after.grant).toEqual(f.before.grant)
    expect(f.persist).toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it("Given pending management upload and an owner guard denial, When draining, Then leave serialized pending state unchanged", async () => {
  const f = await pendingManagementFixture()
  const before = f.inspector.serialize()
  try {
    await expect(f.inspector.drainPending(async () => { throw new Error("Owner authorization changed") }))
      .rejects.toThrow("Owner authorization changed")

    expect(f.inspector.serialize()).toBe(before)
    expect(f.upload).not.toHaveBeenCalled()
    expect(f.inventory).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
    expect(f.persist).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it("Given owner device revocation in encrypted Rusty, When a read-only pull observes it, Then deny that device and never upload", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const initialSerialized = replica.serialize();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const revocation = await createWorkspaceDeviceRevocation(data.owner, data.packet.workspaceId,
    data.owner.identity.personId, data.owner.device.deviceId, Automerge.getHeads(document), [data.owner.certificate]);
  Automerge.free(document);
  const remoteSnapshot = structuredClone(data.packet.initial);
  remoteSnapshot.authorization.authority.deviceRevocations.push({ record: revocation.record, signer: revocation.authority });
  const remoteObject = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...remoteSnapshot })));
  const remoteId = await blindObjectId(remoteObject);
  const inventory = vi.fn(async (_access: unknown, after: number) => after < 1
    ? { objects: [{ objectId: remoteId, sequence: 1 }], cursor: 1, hasMore: false }
    : { objects: [], cursor: after, hasMore: false });
  const download = vi.fn(async () => remoteObject);
  const upload = vi.fn(async () => { throw new Error("Read-only inspector must not upload"); });
  const transport = { inventory, download, upload } as unknown as ReplicaTransport;
  const persist = vi.fn<(value: string) => Promise<void>>(async () => {});
  const identity = { personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
    certificates: [data.owner.certificate] };
  const inspector = await AutomationReplica.inspectForManagement(initialSerialized, data.automation, persist, transport);
  expect(() => inspector.assertOwner(identity, data.owner.device.deviceId)).not.toThrow();
  await expect(inspector.pull(async () => inspector.assertOwner(identity, data.owner.device.deviceId)))
    .rejects.toThrow(/revoked|owner|authority/i);
  expect(inventory).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith(expect.anything(), remoteId);
  expect(upload).not.toHaveBeenCalled();
  expect(persist).toHaveBeenCalled();

  const refreshed = await AutomationReplica.inspectForManagement(inspector.serialize(), data.automation, persist, transport);
  expect(() => refreshed.assertOwner(identity, data.owner.device.deviceId)).toThrow(/revoked|owner|authority/i);
  expect(inventory).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledTimes(1);
  expect(upload).not.toHaveBeenCalled();
});

it("Given an admitted ownership transfer, When inspecting old automation history, Then only the certified successor controls it", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const serialized = JSON.parse(replica.serialize());
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(serialized.rawDocument));
  const successor = await profileFromIdentitySeedForDevice(crypto.getRandomValues(new Uint8Array(32)), "Workspace successor",
    crypto.getRandomValues(new Uint8Array(32)));
  const transfer = await createWorkspaceOwnershipTransfer(data.owner, data.packet.workspaceId, {
    personId: successor.identity.personId, publicKey: successor.identity.publicKey, certificates: [successor.certificate],
  }, Automerge.getHeads(document), 2);
  Automerge.free(document);
  serialized.authority.ownershipTransfers.push(transfer);
  serialized.authority.currentOwner = { personId: successor.identity.personId, publicKey: successor.identity.publicKey,
    certificates: [successor.certificate] };
  serialized.authority.currentEpoch = 2;
  const historical = await recoverFixtureAdmission(serialized, data.automation);
  const inspector = await AutomationReplica.inspectForManagement(historical, data.automation, async () => {});
  expect(() => inspector.assertOwner({ personId: successor.identity.personId, publicKey: successor.identity.publicKey,
    certificates: [successor.certificate] }, successor.device.deviceId)).not.toThrow();
  expect(() => inspector.assertOwner({ personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
    certificates: [data.owner.certificate] }, data.owner.device.deviceId)).toThrow(/owner|authority|revoked/i);
  expect(inspector.describe("https://automation.example.test", data.packet.workspaceId, "typed-intake"))
    .toMatchObject({ definitionId: "typed-intake", executorPersonId: data.automation.identity.personId,
      grantId: data.packet.grant.payload.grantId });
  await expect(AutomationReplica.restore(historical, data.automation, async () => {})).rejects.toThrow(/authority|epoch|owner/i);

  const forged = structuredClone(serialized);
  const firstSignatureChar = forged.authority.ownershipTransfers[0].signature[0] === "X" ? "Y" : "X";
  forged.authority.ownershipTransfers[0].signature = `${firstSignatureChar}${forged.authority.ownershipTransfers[0].signature.slice(1)}`;
  await expect(AutomationReplica.inspectForManagement(JSON.stringify(forged), data.automation, async () => {}))
    .rejects.toThrow(/checkpoint requires recovery/i);
  await expect(recoverFixtureAdmission(forged, data.automation)).rejects.toThrow(/ownership|transfer|signature|authority/i);
});

it("Given an explicitly signed Applied binding, when a new confirmed application is created, then it starts in Applied and duplicate delivery creates no second card", async () => {
  const data = await fixture();
  const doc = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const board = doc.entities[data.packet.bindings.boardId];
  if (board.kind !== "board") throw new Error("Missing board");
  const applied = board.preset!.bindings["status.applied"]!;
  const bindings = { ...data.packet.bindings, columns: { ...data.packet.bindings.columns, applied } };
  const grant = await createAutomationWorkspaceGrant(data.owner, data.packet.workspaceId, data.automation.identity.personId,
    { ...data.packet.grant.payload.automation!, columns: bindings.columns });
  const replica = await AutomationReplica.activate({ ...data.packet, grant, bindings }, data.automation);
  const created = await replica.createLead("new-application", { company: "Example GmbH", role: "Senior Engineer", messageIds: ["<original@example.test>"], sourceText: '{"messageIds":["forged"]}' }, {}, applied);
  expect(replica.candidates().find(card => card.cardId === created.cardId)?.messageIds).toEqual(["<original@example.test>"]);
  expect(replica.candidates().find(card => card.cardId === created.cardId)?.columnId).toBe(applied);
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
  expect(restored.candidates().find(card => card.cardId === created.cardId)?.messageIds).toEqual(["<original@example.test>"]);
  expect(await replica.createLead("new-application", { company: "Example GmbH", role: "Senior Engineer" }, {}, applied)).toEqual({ cardId: created.cardId, duplicate: true });
  Automerge.free(doc);
});

it("Given a newly authored and admitted Lead, when its controls and candidates are read with no budget for duplicate admission, then verified results remain available and expired grants still fail", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const created = await replica.createLead("admitted-lead", { company: "Example GmbH", role: "Senior Engineer" }, {});
  const admission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission").mockImplementation(() => { throw new Error("Duplicate admission exhausted CPU budget"); });
  try {
    expect(replica.controlForRuntime().state).toBe("active");
    expect(replica.candidates().find(card => card.cardId === created.cardId)?.columnId).toBe(data.packet.bindings.columns.lead);
    vi.useFakeTimers();
    vi.setSystemTime(data.packet.grant.payload.automation!.expiresAt + 1);
    expect(() => replica.controlForRuntime()).toThrow(/expired/);
  } finally { admission.mockRestore(); vi.useRealTimers(); }
});

it("Given durably admitted evidence, when a fresh request restores the same replica, then reuse verification without replay and still enforce grant expiry", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const admission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission").mockImplementation(() => {
    throw new Error("Unchanged durable evidence was replayed");
  });
  const persisted: string[] = [];
  try {
    const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async value => { persisted.push(value); });
    expect(restored.controlForRuntime().state).toBe("active");
    expect(persisted).toEqual([]);
    expect(admission).not.toHaveBeenCalled();
    vi.useFakeTimers();
    vi.setSystemTime(data.packet.grant.payload.automation!.expiresAt + 1);
    await expect(AutomationReplica.restore(restored.serialize(), data.automation, async () => {})).rejects.toThrow(/expired/);
  } finally { admission.mockRestore(); vi.useRealTimers(); }
});

it.each(["document", "authority", "proof", "classification", "device key", "policy", "malformed classification"])("Given a sealed admission, when its %s changes, then refuse runtime authority without replay", async field => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const state = JSON.parse(replica.serialize());
  if (field === "document") {
    const doc = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(state.rawDocument));
    const changed = Automerge.change(doc, draft => { draft.title = "Unverified change"; });
    state.rawDocument = encodeBlindBytes(Automerge.save(changed));
    Automerge.free(changed);
  }
  if (field === "authority") state.authority.genesisEpoch++;
  if (field === "proof") state.authorizations[0].signed.signature = "A".repeat(86);
  if (field === "classification") state.admissionCache.payload.classification.decisions[0].status.role = "visitor";
  if (field === "malformed classification") state.admissionCache.payload.classification.decisions[0] = null;
  const policy = field === "policy" ? vi.spyOn(WasmTincanbanAdmission, "causalAdmissionPolicyId").mockReturnValue("changed-policy") : undefined;
  const profile = field === "device key" ? { ...data.automation,
    device: { ...data.automation.device, publicKey: "A".repeat(43) } } : data.automation;
  const admission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission").mockImplementation(() => { throw new Error("Full verification required"); });
  try {
    await expect(AutomationReplica.restore(JSON.stringify(state), profile, async () => {})).rejects.toThrow(/checkpoint requires recovery/i);
    expect(admission).not.toHaveBeenCalled();
  } finally { admission.mockRestore(); policy?.mockRestore(); }
});

it("Given admitted automation history, when one local command creates and moves a card, then verify each new change without replaying earlier history", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const admission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission").mockImplementation(() => {
    throw new Error("Local command replayed admitted history");
  });
  try {
    const created = await replica.createLead("incremental-create", { company: "Example", role: "Engineer" }, {});
    const candidate = replica.candidates().find(card => card.cardId === created.cardId)!;
    await replica.moveCard("incremental-move", created.cardId, data.packet.bindings.columns.interview, candidate.workflow!);
    expect(replica.candidates().find(card => card.cardId === created.cardId)?.columnId).toBe(data.packet.bindings.columns.interview);
    expect(admission).not.toHaveBeenCalled();
    const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
    expect(restored.candidates().find(card => card.cardId === created.cardId)?.columnId).toBe(data.packet.bindings.columns.interview);
    const uncached = JSON.parse(replica.serialize());
    delete uncached.admissionCache;
    await expect(AutomationReplica.restore(JSON.stringify(uncached), data.automation, async () => {}))
      .rejects.toThrow(/checkpoint requires recovery/i);
    expect(admission).not.toHaveBeenCalled();
  } finally { admission.mockRestore(); }
});

it("Given already verified workspace evidence, when controls are checked repeatedly, then reuse the admitted control and still reject expired grants", async () => {
  const data = await typedFixture();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const admission = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission").mockImplementation(() => { throw new Error("Admission CPU budget exhausted"); });
  const open = vi.spyOn(replica as unknown as { admittedDocument(): Automerge.Doc<WorkspaceDocumentV2> }, "admittedDocument");
  try {
    const control = replica.controlForRuntime();
    expect(control.state).toBe("active");
    expect(replica.controlForRuntime()).toEqual(control);
    expect(open).not.toHaveBeenCalled();
    expect(replica.observationForRuntime("https://automation.example.test", "unchanged-evidence").state).toBe("active");
    vi.useFakeTimers();
    vi.setSystemTime(data.packet.grant.payload.automation!.expiresAt + 1);
    expect(() => replica.controlForRuntime()).toThrow(/expired/);
  } finally { open.mockRestore(); admission.mockRestore(); vi.useRealTimers(); }
});

it("Given a signed workspace with over 312k text operations, when automation activates, restores and creates a lead, then its controls remain admitted within the policy memory budget", async () => {
  const data = await typedFixture();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const added = await executeCommand(document, { kind: "createItem", parentId: data.packet.bindings.columns.lead,
    title: "Large source", body: "Source text. ".repeat(26_100), values: {
      [data.packet.bindings.fieldIds.company]: "Example", [data.packet.bindings.fieldIds.role]: "Engineer",
    } }, data.owner);
  if (!added.ok) throw new Error(added.error.message);
  expect(Automerge.stats(added.value.newDoc).numOps).toBeGreaterThan(312_000);
  data.packet.initial = await ownerSnapshot(added.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(added.value.newDoc);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  expect(replica.controlForRuntime().state).toBe("active");
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
  expect(restored.controlForRuntime().state).toBe("active");
  const created = await restored.createLead("large-workspace-intake", { company: "Example", role: "Senior engineer" }, {});
  expect(restored.candidates().find(candidate => candidate.cardId === created.cardId)?.columnId).toBe(data.packet.bindings.columns.lead);
  const policyMemoryAfterFirstActivation = initSync().memory.buffer.byteLength;
  const repeated = await AutomationReplica.activate(data.packet, data.automation);
  expect(repeated.controlForRuntime().state).toBe("active");
  const policyMemoryAfterRepeatedActivation = initSync().memory.buffer.byteLength;
  // WebAssembly exposes its linear-memory high-water mark, including unused allocator pages.
  // CI Linux measured 68 MiB for this workload; leave 48 MiB under the Worker's 128 MiB isolate limit.
  const policyMemoryBudget = 80 * 1024 * 1024;
  const memoryPages = (bytes: number) => `${bytes} bytes (${bytes / (64 * 1024)} WebAssembly pages)`;
  expect(policyMemoryAfterRepeatedActivation,
    `Policy memory after repeat: ${memoryPages(policyMemoryAfterRepeatedActivation)}; budget ${memoryPages(policyMemoryBudget)}`)
    .toBeLessThanOrEqual(policyMemoryBudget);
  expect(policyMemoryAfterRepeatedActivation - policyMemoryAfterFirstActivation,
    `Repeated activation growth: ${memoryPages(policyMemoryAfterRepeatedActivation - policyMemoryAfterFirstActivation)}`)
    .toBeLessThanOrEqual(8 * 1024 * 1024);
}, 60_000);

it("Given a modified type contract, when activated, then scope, signature and unsupported types are rejected", async () => {
  const data = await typedFixture();
  for (const patch of [{ type: "run-code" }, { typeVersion: 2 }, { name: "Tampered" },
    { scope: { ...data.packet.definition!.payload.scope, boardId: "another-board" } }]) {
    const packet = { ...data.packet, definition: { ...data.packet.definition!, payload: { ...data.packet.definition!.payload, ...patch } } };
    await expect(AutomationReplica.activate(packet as never, data.automation)).rejects.toThrow();
  }
});

it("Given a version-2 activation missing its contract, when activated, then no legacy default is substituted", async () => {
  const data = await fixture();
  await expect(AutomationReplica.activate({ ...data.packet, version: 2 } as never, data.automation)).rejects.toThrow();
});

it("Given typed activation without its CRDT controls, when activated or restored without the contract, then execution cannot fall back to legacy behavior", async () => {
  const data = await typedFixture(undefined, false, 2);
  const legacy = await fixture();
  await expect(AutomationReplica.activate({ ...data.packet, initial: legacy.packet.initial }, data.automation)).rejects.toThrow();
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const serialized = JSON.parse(replica.serialize());
  delete serialized.definition;
  await expect(AutomationReplica.restore(JSON.stringify(serialized), data.automation, async () => {})).rejects.toThrow();
});

it("Given owner controls delivered through encrypted Rusty, when paused, resumed and deleted, then execution stops, resumes and remains deleted after restart and old snapshot replay", async () => {
  const data = await typedFixture();
  let remoteObject: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  let sequence = 0;
  const transport: ReplicaTransport = {
    inventory: async (_access, after) => remoteObject && after < sequence
      ? { objects: [{ objectId: await blindObjectId(remoteObject), sequence }], cursor: sequence, hasMore: false }
      : { objects: [], cursor: after, hasMore: false },
    download: async () => { if (!remoteObject) throw new Error("Missing remote"); return remoteObject; },
    upload: signedReceipt,
  };
  data.packet.transport = transport;
  let replica = await AutomationReplica.activate(data.packet, data.automation);
  let ownerDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const publish = async (state: "active" | "paused" | "deleted") => {
    const result = await executeCommand(ownerDocument, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state }, data.owner);
    if (!result.ok) throw new Error(result.error.message);
    Automerge.free(ownerDocument); ownerDocument = result.value.newDoc;
    const snapshot = await ownerSnapshot(ownerDocument, data.owner, data.packet);
    remoteObject = await encryptBlindObject(data.packet.blind.scopeId, 1, data.key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...snapshot })));
    sequence++;
    await replica.sync();
  };
  await publish("paused");
  expect(replica.controlForRuntime()).toMatchObject({ state: "paused" });
  await expect(replica.createLead("paused-event", { company: "No", role: "Write" }, {})).rejects.toThrow(/paused/i);
  await publish("active");
  expect(replica.controlForRuntime()).toMatchObject({ state: "active" });
  await replica.createLead("resumed-event", { company: "Acme", role: "Engineer" }, {});
  await publish("deleted");
  replica = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, transport);
  await expect(replica.createLead("deleted-event", { company: "No", role: "Write" }, {})).rejects.toThrow(/deleted/i);
  remoteObject = await encryptBlindObject(data.packet.blind.scopeId, 1, data.key,
    new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial })));
  sequence++;
  await replica.sync();
  expect(replica.controlForRuntime().state).toBe("deleted");
  Automerge.free(ownerDocument);
});

async function fixture(subjectPersonId?: string, applied = false) {
  const owner = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(7), "Owner", new Uint8Array(32).fill(8));
  const automation = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(9), "Automation", new Uint8Array(32).fill(10));
  const document = Automerge.from(createWorkspaceDoc("automation-workspace", "Pipeline", owner.identity.personId, "job-search"), {
    actor: [...decodeBlindBytes(owner.device.deviceId)].map(byte => byte.toString(16).padStart(2, "0")).join(""),
  });
  const board = Object.values(document.entities).find(value => "kind" in value && value.kind === "board")!;
  if (!("kind" in board) || board.kind !== "board") throw new Error("Fixture board missing");
  const bindings = {
    boardId: board.id,
    columns: {
      lead: board.preset!.bindings["status.lead"]!,
      ...(applied ? { applied: board.preset!.bindings["status.applied"]! } : {}),
      interview: board.preset!.bindings["status.interview"]!,
      rejected: board.preset!.bindings["status.rejected"]!,
    },
    fieldIds: {
      company: board.preset!.bindings["field.company"]!,
      role: board.preset!.bindings["field.role"]!,
      jobUrl: board.preset!.bindings["field.url"]!,
      notes: board.preset!.bindings["field.notes"]!,
      sourceText: board.preset!.bindings["field.sourceText"]!,
    },
  };
  const ownerAuthority = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] };
  const authority = {
    genesisOwner: ownerAuthority, genesisEpoch: 1,
    currentOwner: ownerAuthority, currentEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [],
  };
  const changes = Automerge.getAllChanges(document).map(bytes => Automerge.decodeChange(bytes).hash);
  const ownerProof = await signEnvelope(owner.privateKeys.devicePrivateKey, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: document.id,
    hashes: changes, personId: owner.identity.personId, deviceId: owner.device.deviceId,
  }, owner.device.deviceId);
  const authorization = {
    version: 1 as const,
    records: [{ signed: ownerProof, publicKey: owner.identity.publicKey, certificates: [owner.certificate],
      ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] }],
    authority,
  };
  const grant = await createAutomationWorkspaceGrant(owner, document.id, subjectPersonId ?? automation.identity.personId, {
    version: 1, boardId: board.id, columns: bindings.columns, fieldIds: Object.values(bindings.fieldIds),
    expiresAt: Date.now() + 60 * 60_000,
  });
  const signer = await receiptSigner();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const blind = {
    origin: "https://rusty.example.test", scopeId: "opaque-scope", servicePublicKey: signer.publicKey, readToken: "read", writeToken: "write",
    policyRevision: 1, workspaceId: document.id, keyEpoch: 1, contentKey: encodeBlindBytes(key), cursor: 0, lastUploaded: "",
  };
  const persisted: string[] = [];
  const packet: AutomationActivationPacket = {
    version: 1, workspaceId: document.id, blind, grant, bindings,
    initial: { document: encodeBlindBytes(Automerge.save(document)), authorization, chat: null },
    persist: async value => { persisted.push(value); },
    transport: capturedRuntimeTransport(),
  };
  Automerge.free(document);
  return { owner, automation, packet, key, persisted };
}

it.each([
  { existing: 0, hasPosting: true, atsReceipt: false },
  { existing: 9, hasPosting: true, atsReceipt: false },
  { existing: 1, hasPosting: false, atsReceipt: false },
  { existing: 1, hasPosting: false, atsReceipt: true },
])("Given a confirmed application, $existing existing vacancies with posting URL=$hasPosting and ATS template=$atsReceipt, When forwarded mail is processed, Then create one Applied card and deduplicate delivery", async ({ existing, hasPosting, atsReceipt }) => {
  const id = `receipt-${crypto.randomUUID()}`;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const identitySecret = "test-only-identity-secret-at-least-thirty-two-bytes";
  const storageSecret = "test-only-storage-secret-at-least-thirty-two-bytes";
  const identity = await stub.provisionIdentity(id, identitySecret);
  const data = await typedFixture(identity.identity.personId, true);
  let document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  for (let index = 0; index < existing; index++) {
    const added = await executeCommand(document, { kind: "createItem", parentId: data.packet.bindings.columns.lead,
      title: `Old vacancy ${index}`, body: "", values: { [data.packet.bindings.fieldIds.company]: "Example GmbH",
        [data.packet.bindings.fieldIds.role]: `Other role ${index}`, [data.packet.bindings.fieldIds.jobUrl]: `https://jobs.example.test/old-${index}` } }, data.owner);
    if (!added.ok) throw new Error(added.error.message);
    Automerge.free(document); document = added.value.newDoc;
  }
  data.packet.initial = await ownerSnapshot(document, data.owner, data.packet);
  Automerge.free(document);
  const testEnv = { ...env, IDENTITY_STORAGE_SECRET: identitySecret, EVENT_STORAGE_SECRET: storageSecret,
    AI: receiptAi, INTEGRATIONS_JSON: JSON.stringify([{ id, workspaceId: data.packet.workspaceId,
      scope: { version: 1, ...data.packet.bindings, expiresAt: "2099-01-01T00:00:00.000Z" },
      emailAddress: "intake@example.test", allowedForwarders: ["owner@example.test"] }]) } as unknown as WorkerEnv;
  const role = atsReceipt ? "Senior Full-Stack Engineer – AI-Driven Development (m/f/d)"
    : hasPosting ? "Senior Engineer" : "Senior Full Stack Engineer | Experimentation - Product Analytics | Germany | Remote";
  const subject = atsReceipt ? "Your application has landed with us"
    : hasPosting ? "Application received" : "Thank you for applying to Example GmbH";
  const text = atsReceipt
    ? `Thank you for applying for the ${role} role at Example GmbH. We have received your application and are glad you are interested in joining us.`
    : hasPosting
    ? `We received your application for ${role} at Example GmbH. https://jobs.example.test/42`
    : `Thank you for your interest in Example GmbH! We wanted to let you know we received your application for ${role}, and are delighted that you would consider joining our team!`;
  const mime = `From: noreply@example.test\r\nTo: owner@example.test\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <new-application@example.test>\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\n${text}`;
  const deliver = () => worker.email({ from: "owner@example.test", to: "intake@example.test", rawSize: mime.length,
    raw: new Response(mime).body!, setReject: (reason: string) => { throw new Error(reason); } } as ForwardableEmailMessage, testEnv);
  const eventId = await blindHash(new TextEncoder().encode(`${id}:email:<new-application@example.test>`));
  await runInDurableObject(stub, instance => { setExecutionFixture(instance, "__tincanban_test_replica_transport__", capturedRuntimeTransport()); });
  await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
  await deliver();
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "jobPageFetcher", () => async () => {
      if (!hasPosting) throw new Error("No vacancy page is available");
      return new Response('<script type="application/ld+json">{"@type":"JobPosting","title":"Senior Engineer","hiringOrganization":{"name":"Example GmbH"},"description":"Build software"}</script>', { headers: { "content-type": "text/html" } });
    });
    await instance.alarm();
    expect((await instance.getEvent(eventId))).toMatchObject({ status: "applied", result: { action: { columnId: data.packet.bindings.columns.applied } } });
    await ctx.storage.deleteAlarm();
  });
  await deliver();
  const stored = JSON.parse((await stub.loadReplicaState(storageSecret))!);
  const storedDocument = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(stored.rawDocument));
  const cards = Object.values(storedDocument.entities).filter(isItem);
  expect(cards).toHaveLength(existing + 1);
  expect(cards.find(card => card.placement.parentId === data.packet.bindings.columns.applied)).toMatchObject({
    placement: { parentId: data.packet.bindings.columns.applied }, values: { [data.packet.bindings.fieldIds.role]: role } });
  Automerge.free(storedDocument);
  await runInDurableObject(stub, async (_instance, ctx) => { await ctx.storage.deleteAlarm(); });
});

it.each([false, true])("Given an overdue alarm and website=%s intake, when new work arrives, then it rearms a future alarm without losing queued work", async website => {
  const stub = (env as WorkerEnv).AUTOMATION.getByName(`overdue-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance, ctx) => {
    await ctx.storage.setAlarm(Date.now() - 60_000);
    const input = { eventId: "new-work", sourceId: "new-work", bodyHash: "hash", payload: "pending-payload" };
    if (website) await instance.enqueueWebsite({ ...input, nonce: "nonce", challengeExpiresAt: Date.now() + 60_000 });
    else await instance.enqueueEmail(input);
    expect((await instance.getEvent(input.eventId))?.status).toBe("pending");
    expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
    await ctx.storage.deleteAlarm();
  });
});

it("Given a paused durable automation and queued event, when alarm fires, then queue stays pending without attempts and control polling continues even with an empty queue", async () => {
  const id = `paused-${crypto.randomUUID()}`;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const identitySecret = "test-only-identity-secret-at-least-thirty-two-bytes";
  const storageSecret = "test-only-storage-secret-at-least-thirty-two-bytes";
  const identity = await stub.provisionIdentity(id, identitySecret);
  const data = await typedFixture(identity.identity.personId);
  await runInDurableObject(stub, instance => { setExecutionFixture(instance, "__tincanban_test_replica_transport__", capturedRuntimeTransport()); });
  try {
    await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
    const state = JSON.parse((await stub.loadReplicaState(storageSecret))!);
    const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(state.rawDocument));
    const paused = await executeCommand(document, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state: "paused" }, data.owner);
    if (!paused.ok) throw new Error(paused.error.message);
    const snapshot = await ownerSnapshot(paused.value.newDoc, data.owner, data.packet);
    state.rawDocument = snapshot.document; state.authorizations = snapshot.authorization.records;
    await stub.saveReplicaState(storageSecret, JSON.stringify(state));
    await runInDurableObject(stub, async (instance, ctx) => {
      setExecutionFixture(instance, "env", { ...env, IDENTITY_STORAGE_SECRET: identitySecret, EVENT_STORAGE_SECRET: storageSecret,
        AI: { run: () => { throw new Error("Paused automation must not call AI"); } } });
      await ctx.storage.deleteAlarm();
      await instance.alarm();
      expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
      await instance.enqueueEmail({ eventId: "paused-event", sourceId: "paused-event", bodyHash: "hash", payload: "unused-on-pause" });
      await instance.alarm();
      expect((await instance.getEvent("paused-event"))?.status).toBe("pending");
      const row = ctx.storage.sql.exec<{ attempt: number }>("SELECT attempt FROM events WHERE event_id = 'paused-event'").one();
      expect(row.attempt).toBe(0);
      expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
      await ctx.storage.deleteAlarm();
    });
    Automerge.free(document); Automerge.free(paused.value.newDoc);
  } finally {
    await runInDurableObject(stub, async (_instance, ctx) => { await ctx.storage.deleteAlarm(); });
  }
});

it("Given a verified durable replica, when management advances a self-echo cursor and execution resumes, then share admission without restoring history again", async () => {
  const id = `poll-cache-${crypto.randomUUID()}`;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const identitySecret = "test-only-identity-secret-at-least-thirty-two-bytes";
  const storageSecret = "test-only-storage-secret-at-least-thirty-two-bytes";
  const identity = await stub.provisionIdentity(id, identitySecret);
  const data = await typedFixture(identity.identity.personId);
  const registration = { integrationId: id, workspaceId: data.packet.workspaceId, ownerPersonId: data.owner.identity.personId };
  let incoming: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const transport: ReplicaTransport = { ...capturedRuntimeTransport(), publicDelivery: async () => null,
    inventory: async (_access, after) => incoming && after < 1
      ? { objects: [{ objectId: await blindObjectId(incoming), sequence: 1 }], cursor: 1, hasMore: false }
      : { objects: [], cursor: after, hasMore: false },
    download: async () => { if (!incoming) throw new Error("No self-echo expected yet"); return incoming; } };
  await runInDurableObject(stub, instance => { setExecutionFixture(instance, "__tincanban_test_replica_transport__", transport); });
  await stub.enrollOwner(registration, identitySecret);
  await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
  await runInDurableObject(stub, async (instance, ctx) => {
    setExecutionFixture(instance, "env", { ...env, IDENTITY_STORAGE_SECRET: identitySecret, EVENT_STORAGE_SECRET: storageSecret });
    const execution = executionFixture(instance);
    await execution.classificationContext();
    const firstLoaded = loadedExecutionReplica(instance) as { replica?: object } | undefined;
    if (!firstLoaded?.replica) throw new Error("Expected a loaded runtime replica");
    // Captured runtime acceptance loads the sealed bundle, not this test module's class.
    const runtimeReplica = firstLoaded.replica.constructor as typeof AutomationReplica;
    const restore = vi.spyOn(runtimeReplica, "restore");
    const inspect = vi.spyOn(runtimeReplica, "inspectForManagement");
    try {
      const firstNonce = crypto.randomUUID(), secondNonce = crypto.randomUUID();
      const first = await instance.observeOwner(registration, firstNonce, "https://automation.example.test");
      const firstAdmission = firstLoaded?.replica && Reflect.get(firstLoaded.replica, "admissionCache");
      const second = await instance.observeOwner(registration, secondNonce, "https://automation.example.test");
      expect(first?.signed.payload.nonce).toBe(firstNonce);
      expect(second?.signed.payload.nonce).toBe(secondNonce);
      expect(loadedExecutionReplica(instance)?.replica).toBe(firstLoaded?.replica);
      expect(firstAdmission).toBeDefined();
      expect(firstLoaded?.replica && Reflect.get(firstLoaded.replica, "admissionCache")).toBe(firstAdmission);
      await execution.classificationContext();
      expect(loadedExecutionReplica(instance)?.replica).toBe(firstLoaded?.replica);
      expect(restore).not.toHaveBeenCalled();
      const managementBody = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", integrationId: id,
        executorPersonId: identity.identity.personId };
      const manage = async () => {
        const proof = await signedInstanceRequest(data.owner, "identity", managementBody, id);
        expect(await execution.manageInstance(proof, "identity", managementBody, reviewOrigin)).not.toBeNull();
      };
      await manage();
      await execution.classificationContext();
      await manage();
      expect(restore).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      incoming = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
        new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial })));
      await manage();
      expect(JSON.parse((await execution.loadReplicaState(storageSecret))!).blind.cursor).toBe(1);
      expect(loadedExecutionReplica(instance)?.replica).toBe(firstLoaded?.replica);
      await execution.classificationContext();
      await manage();
      expect(restore).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      const expiredClock = vi.spyOn(Date, "now").mockReturnValue(data.packet.grant.payload.automation!.expiresAt + 1);
      try {
        await expect(execution.classificationContext()).rejects.toThrow(/expired/i);
        await manage();
        expect(inspect).not.toHaveBeenCalled();
      }
      finally { expiredClock.mockRestore(); }
      expect(restore).not.toHaveBeenCalled();
      const commit = vi.spyOn(ctx.storage, "transactionSync").mockImplementation(() => { throw new Error("Disk commit rejected"); });
      try { await expect(execution.classificationContext()).rejects.toThrow("Disk commit rejected"); }
      finally { commit.mockRestore(); }
      expect(loadedExecutionReplica(instance)).toBeUndefined();
      await execution.classificationContext();
      expect(restore).toHaveBeenCalledOnce();
      expect(loadedExecutionReplica(instance)?.replica).not.toBe(firstLoaded.replica);
      const serialized = (await instance.loadReplicaState(storageSecret))!;
      const currentProfile = await Reflect.apply(Reflect.get(execution, "getIdentityProfile"), execution,
        [id, identitySecret]) as Awaited<ReturnType<typeof profileFromIdentitySeedForDevice>>;
      const changedProfile = { ...currentProfile, certificate: { ...currentProfile.certificate, signature: "A".repeat(86) } };
      await expect(Reflect.apply(Reflect.get(execution, "restoreReplica"), execution,
        [serialized, changedProfile, storageSecret])).rejects.toThrow(/checkpoint requires recovery/i);
      expect(restore).toHaveBeenCalledTimes(2);
      const state = JSON.parse((await instance.loadReplicaState(storageSecret))!);
      state.authorizations = [];
      await instance.saveReplicaState(storageSecret, JSON.stringify(state));
      await expect(instance.observeOwner(registration, crypto.randomUUID(), "https://automation.example.test")).rejects.toThrow();
      expect(loadedExecutionReplica(instance)).toBeUndefined();
      await ctx.storage.deleteAlarm();
    } finally { restore.mockRestore(); inspect.mockRestore(); }
  });
});

it("Given a validated management inspector, when its own guarded pull persists and unchanged reads repeat, then reuse inspection but invalidate externally replaced evidence", async () => {
  const id = `inspection-cache-${crypto.randomUUID()}`;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const identitySecret = "test-only-identity-secret-at-least-thirty-two-bytes";
  const storageSecret = "test-only-storage-secret-at-least-thirty-two-bytes";
  const identity = await stub.provisionIdentity(id, identitySecret);
  const data = await typedFixture(identity.identity.personId);
  let incoming: Awaited<ReturnType<typeof encryptBlindObject>> | undefined;
  const transport: ReplicaTransport = { ...capturedRuntimeTransport(),
    inventory: async (_access, after) => incoming && after < 1
      ? { objects: [{ objectId: await blindObjectId(incoming), sequence: 1 }], cursor: 1, hasMore: false }
      : { objects: [], cursor: after, hasMore: false },
    download: async () => { if (!incoming) throw new Error("No snapshot"); return incoming; } };
  await runInDurableObject(stub, instance => { setExecutionFixture(instance, "__tincanban_test_replica_transport__", transport); });
  await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
  incoming = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
    new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...data.packet.initial })));
  await runInDurableObject(stub, async (instance, ctx) => {
    const execution = executionFixture(instance);
    setExecutionFixture(instance, "env", { ...env, IDENTITY_STORAGE_SECRET: identitySecret, EVENT_STORAGE_SECRET: storageSecret });
    const readInspector = () => Reflect.apply(Reflect.get(execution, "managementInspectorNow"), execution, []) as
      Promise<{ inspector: Awaited<ReturnType<typeof AutomationReplica.inspectForManagement>> }>;
    try {
      const first = await readInspector();
      const guard = async () => first.inspector.assertOwner({ personId: data.owner.identity.personId,
        publicKey: data.owner.identity.publicKey, certificates: [data.owner.certificate] }, data.owner.device.deviceId);
      await first.inspector.pull(guard);
      expect((await readInspector()).inspector).toBe(first.inspector);
      expect(JSON.parse(first.inspector.serialize()).blind.cursor).toBe(1);
      await expect(first.inspector.pull(async () => { throw new Error("Owner request expired"); })).rejects.toThrow("Owner request expired");
      await execution.saveReplicaState(storageSecret, first.inspector.serialize());
      const replaced = await readInspector();
      expect(replaced.inspector).not.toBe(first.inspector);
      expect(replaced.inspector.serialize()).toBe(first.inspector.serialize());
    } finally { await ctx.storage.deleteAlarm(); }
  });
});

it("Given an existing paused or deleted instance, when old activation is replayed, then it preserves pause and rejects resurrection", async () => {
  const id = `replay-${crypto.randomUUID()}`;
  const stub = (env as WorkerEnv).AUTOMATION.getByName(id);
  const identitySecret = "test-only-identity-secret-at-least-thirty-two-bytes";
  const storageSecret = "test-only-storage-secret-at-least-thirty-two-bytes";
  const identity = await stub.provisionIdentity(id, identitySecret);
  const data = await typedFixture(identity.identity.personId);
  await runInDurableObject(stub, instance => { setExecutionFixture(instance, "__tincanban_test_replica_transport__", capturedRuntimeTransport()); });
  try {
    await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
    for (const desired of ["paused", "deleted"] as const) {
      const state = JSON.parse((await stub.loadReplicaState(storageSecret))!);
      const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(state.rawDocument));
      const changed = await executeCommand(document, { kind: "setAutomationState", automationId: automationEntityId("typed-intake"), state: desired }, data.owner);
      if (!changed.ok) throw new Error(changed.error.message);
      const snapshot = await ownerSnapshot(changed.value.newDoc, data.owner, data.packet);
      state.rawDocument = snapshot.document; state.authorizations = snapshot.authorization.records;
      const executor = await runInDurableObject(stub, (instance) => {
        const execution = executionFixture(instance);
        return Reflect.apply(Reflect.get(execution, "getIdentityProfile"), execution, [id, identitySecret]);
      }) as Awaited<ReturnType<typeof profileFromIdentitySeedForDevice>>;
      await stub.saveReplicaState(storageSecret, await recoverFixtureAdmission(state, executor));
      const replay = await stub.activateReplica(id, identitySecret, storageSecret, data.packet);
      expect(replay).toMatchObject(desired === "paused" ? { ok: true, status: "paused" } : { ok: false, status: 422 });
      Automerge.free(document); Automerge.free(changed.value.newDoc);
    }
    await runInDurableObject(stub, async (_instance, ctx) => { await ctx.storage.deleteAlarm(); });
  } finally { await runInDurableObject(stub, async (_instance, ctx) => { await ctx.storage.deleteAlarm(); }); }
});

async function signedReceipt(access: Parameters<ReplicaTransport["upload"]>[0], object: Parameters<ReplicaTransport["upload"]>[1], requestId?: string): Promise<BlindReceipt> {
  const signer = await receiptSigner();
  if (access.servicePublicKey !== signer.publicKey) throw new Error("Receipt signer must match the pinned service key");
  const payload = { kind: "blind-storage-receipt" as const, version: 2 as const, serviceId: signer.serviceId,
    scopeId: access.scopeId, keyEpoch: object.keyEpoch, objectId: await blindObjectId(object),
    sequence: 1, policyRevision: access.policyRevision, requestId: requestId ?? "request-1" };
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signer.pair.privateKey,
    new TextEncoder().encode(`RUSTY/2/${payload.kind}\0${canonicalBlindJson(payload)}`)));
  return { payload, signerKeyId: signer.serviceId, signature: encodeBlindBytes(signature) };
}

let receiptSignerPromise: ReturnType<typeof createReceiptSigner> | undefined;
function receiptSigner() { return receiptSignerPromise ??= createReceiptSigner(); }
async function createReceiptSigner() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { pair, publicKey: encodeBlindBytes(publicKey), serviceId: await blindHash(publicKey) };
}

describe("AutomationReplica in workerd with the compiled Rust policy", () => {
  it("Given a confirmed Worker snapshot, when the next scoped edit is signed, then upload document changes with the current proofs", async () => {
    const data = await typedFixture();
    const uploads: BlindObject[] = [];
    data.packet.transport = { inventory: async (_access, cursor) => ({ objects: [], cursor, hasMore: false }),
      download: async () => { throw new Error("Unexpected download"); },
      upload: async (access, object, requestId) => { uploads.push(object); return signedReceipt(access, object, requestId); } };
    const replica = await AutomationReplica.activate(data.packet, data.automation);
    await replica.createLead("first-signed-delta-event", { company: "First", role: "Engineer" }, {});
    await replica.sync();
    await replica.createLead("second-signed-delta-event", { company: "Second", role: "Engineer" }, {});
    await replica.sync();
    const plaintext = await decryptBlindObject(uploads.at(-1)!, data.packet.blind.scopeId, 1, data.key);
    expect(JSON.parse(new TextDecoder().decode(plaintext))).toMatchObject({ version: 3, kind: "document-changes",
      authorization: { records: expect.any(Array) }, changes: expect.any(Array) });
  });

  it("Given an owner-signed document delta, when the Worker pulls it, then admit the edit and advance the durable cursor", async () => {
    const data = await typedFixture();
    const active = await AutomationReplica.activate(data.packet, data.automation);
    const before = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
    const added = await executeCommand(before, { kind: "createItem", parentId: data.packet.bindings.columns.lead,
      title: "Delta owner update", body: "", values: {
        [data.packet.bindings.fieldIds.company]: "Delta owner", [data.packet.bindings.fieldIds.role]: "Engineer",
      } }, data.owner);
    if (!added.ok) throw new Error(added.error.message);
    try {
      const snapshot = await ownerSnapshot(added.value.newDoc, data.owner, data.packet);
      const changes = Automerge.getChanges(before, added.value.newDoc).map(encodeBlindBytes);
      const remote = await encryptBlindObject(data.packet.blind.scopeId, 1, data.key,
        new TextEncoder().encode(JSON.stringify({ version: 3, kind: "document-changes", workspaceId: data.packet.workspaceId,
          authorization: snapshot.authorization, chat: snapshot.chat, heads: Automerge.getHeads(added.value.newDoc), changes })));
      const transport: ReplicaTransport = {
        inventory: async (_access, after) => after < 1
          ? { objects: [{ objectId: await blindObjectId(remote), sequence: 1 }], cursor: 1, hasMore: false }
          : { objects: [], cursor: after, hasMore: false },
        download: async () => remote, upload: signedReceipt,
      };
      const saved: string[] = [];
      const receiver = await AutomationReplica.restore(active.serialize(), data.automation, async value => { saved.push(value); }, transport);
      const admit = vi.spyOn(WasmTincanbanAdmission, "evaluateCausalAdmission");
      try {
        await receiver.sync();
        expect(receiver.candidates()).toContainEqual(expect.objectContaining({ company: "Delta owner", role: "Engineer" }));
        expect(JSON.parse(saved.at(-1)!).blind.cursor).toBe(1);
        expect(admit).not.toHaveBeenCalled();
      } finally { admit.mockRestore(); }
    } finally { Automerge.free(added.value.newDoc); }
  });

  async function runWorkerReplicaHostVector(vector: ReplicaHostContractVector): Promise<ReplicaHostVectorObservation> {
    const { automation, packet, persisted } = await fixture();
    const originalPersist = packet.persist!;
    let durableGeneration = 0;
    let adapterGeneration = 0;
    let racedHostWrite = false;
    packet.persist = async serialized => {
      if (adapterGeneration !== durableGeneration) throw new Error("Durable host persistence CAS conflict");
      await originalPersist(serialized);
      durableGeneration += 1;
      adapterGeneration = durableGeneration;
    };
    let loseFirstResponse = vector === "response-loss-restart";
    const uploads: ReplicaHostPending[] = [];
    let pendingAtUpload: ReplicaHostPending | undefined;
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
      download: async () => { throw new Error("Unexpected download"); },
      upload: async (access, object, requestId) => {
        const sent = { object: structuredClone(object), requestId: requestId ?? "" };
        const pending = JSON.parse(persisted.at(-1) ?? "null").pending as { object: BlindObject; requestId: string } | undefined;
        pendingAtUpload ??= pending && { object: structuredClone(pending.object), requestId: pending.requestId };
        uploads.push(sent);
        if (loseFirstResponse) { loseFirstResponse = false; throw new Error("Response lost after durable save"); }
        if (vector === "revoked-credential") return uploadBlindObject(access, object, sent.requestId, 0,
          async () => Response.json({ message: "Scope credential revoked" }, { status: 403 }));
        if (vector === "wrong-signed-receipt") return signedReceipt(access, object, `${sent.requestId}-wrong`);
        const receipt = await signedReceipt(access, object, sent.requestId);
        if (vector === "failed-ack-cas" && !racedHostWrite) {
          const current = persisted.at(-1)!;
          if (!JSON.parse(current).pending) throw new Error("Expected durable pending request during host race");
          racedHostWrite = true;
          persisted.push(current);
          durableGeneration += 1;
        }
        return receipt;
      },
    };
    packet.transport = transport;
    const replica = await AutomationReplica.activate(packet, automation);
    await replica.createLead(`replica-contract-${vector}`, { company: "Contract vector", role: "Engineer" }, {});
    const savedBefore = JSON.parse(persisted.at(-1)!) as { blind: { cursor: number; lastUploaded: string } };
    const acknowledgementBefore = { cursor: savedBefore.blind.cursor, lastUploaded: savedBefore.blind.lastUploaded };
    let failure: unknown;
    let retryUpload: ReplicaHostPending | undefined;
    if (vector === "response-loss-restart") {
      try { await replica.sync(); } catch (error) { failure = error; }
      const afterLoss = persisted.at(-1)!;
      const restored = await AutomationReplica.restore(afterLoss, automation, packet.persist, transport);
      await restored.sync();
      const retry = uploads[1];
      if (retry) retryUpload = retry;
    } else {
      try { await replica.sync(); } catch (error) { failure = error; }
    }
    const after = JSON.parse(persisted.at(-1)!) as {
      blind: { cursor: number; lastUploaded: string }; pending?: { object: BlindObject; requestId?: string };
    };
    return {
      pendingAtUpload,
      upload: uploads[0]!,
      pendingAfter: after.pending?.requestId ? { object: structuredClone(after.pending.object), requestId: after.pending.requestId } : undefined,
      acknowledgementBefore,
      acknowledgementAfter: { cursor: after.blind.cursor, lastUploaded: after.blind.lastUploaded },
      uploadCount: uploads.length,
      ...(retryUpload ? { retryUpload } : {}),
      ...(failure === undefined ? {} : { failure }),
    };
  }

  it("Given the shared replica contract vectors, when the Worker host adapter runs, then preserve exact pending and acknowledgement invariants", async () => {
    await runReplicaHostContractVectors(runWorkerReplicaHostVector);
  });

  it("Given an active Worker, when a real change is admitted and its event is replayed, then history usage advances once", async () => {
    const { automation, packet, persisted } = await fixture();
    const replica = await AutomationReplica.activate(packet, automation);
    const before = JSON.parse(replica.serialize()).historyUsage as { admittedChanges: number; encodedBytes: number };

    const created = await replica.createLead("history-accounting-event", { company: "Acme", role: "Engineer" }, {});
    expect(created.duplicate).toBe(false);
    const after = JSON.parse(replica.serialize()).historyUsage as { admittedChanges: number; encodedBytes: number };
    expect(after.admittedChanges).toBe(before.admittedChanges + 1);
    expect(after.encodedBytes).toBeGreaterThan(before.encodedBytes);

    const committed = persisted.at(-1);
    await expect(replica.createLead("history-accounting-event", { company: "Acme", role: "Engineer" }, {}))
      .resolves.toMatchObject({ cardId: created.cardId, duplicate: true });
    expect(replica.serialize()).toBe(committed);
  });

  it("Given the Worker history limit is reached, when another event is processed, then preserve document and retry state", async () => {
    const { automation, packet } = await fixture();
    const replica = await AutomationReplica.activate(packet, automation);
    const saturated = { baselineId: null, admittedChanges: 512, encodedBytes: 0 };
    const writes: string[] = [];
    const capped = await AutomationReplica.restore(replica.serialize(), automation,
      async value => { writes.push(value); }, packet.transport);
    // Exercise the authoring guard at its in-memory threshold independently of cold-state recounting.
    Reflect.set(capped, "historyUsage", saturated);
    const before = capped.serialize();
    const candidatesBefore = capped.candidates();
    const inspector = capped.managementInspector();
    expect(inspector.describe(reviewOrigin, packet.workspaceId, "typed-intake").historyUsage)
      .toMatchObject({ baselineId: null, admittedChanges: 512, archiveRequired: true });

    await expect(capped.createLead("history-budget-blocked", { company: "Acme", role: "Engineer" }, {}))
      .rejects.toThrow(/archive older history/i);

    expect(capped.serialize()).toBe(before);
    expect(writes).toHaveLength(0);
    expect(capped.candidates()).toEqual(candidatesBefore);
  });

  it.each(["legacy fallback", "saturated saved counters"])("Given %s but a small fully admitted document, when checkpoint recovery is requested, then derive real usage before the next scoped command", async scenario => {
    const data = await fixture();
    const replica = await AutomationReplica.activate(data.packet, data.automation);
    const saved = JSON.parse(replica.serialize());
    const expected = structuredClone(saved.historyUsage);
    if (scenario === "legacy fallback") { saved.version = 1; delete saved.historyUsage; }
    else saved.historyUsage = { baselineId: null, admittedChanges: 512, encodedBytes: 4 * 1024 * 1024 };
    const writes: string[] = [];
    const recovered = await recoverFixtureAdmission(saved, data.automation, data.packet.transport);
    const restored = await AutomationReplica.restore(recovered, data.automation,
      async value => { writes.push(value); }, data.packet.transport);
    expect(JSON.parse(restored.serialize()).historyUsage).toEqual(expected);
    const inspector = await AutomationReplica.inspectForManagement(recovered, data.automation, async () => {});
    expect(inspector.describe(reviewOrigin, data.packet.workspaceId, "typed-intake").historyUsage)
      .toEqual({ ...expected, archiveRequired: false });
    await restored.createLead("counter-repair", { company: "Counter repair", role: "Engineer" }, {});
    const persisted = JSON.parse(writes.at(-1)!);
    expect(persisted.historyUsage.admittedChanges).toBe(expected.admittedChanges + 1);
    expect(persisted.historyUsage.encodedBytes).toBeGreaterThan(expected.encodedBytes);
    expect(persisted.historyUsage.encodedBytes).toBeLessThan(4 * 1024 * 1024);
  });

  it("Given saturated active history, when an admitted Owner snapshot arrives, then pull it and report maintenance while new automation authoring stays blocked", async () => {
    const data = await typedFixture();
    const replica = await AutomationReplica.activate(data.packet, data.automation);
    const saturated = JSON.parse(replica.serialize());
    saturated.historyUsage = { baselineId: null, admittedChanges: 512, encodedBytes: 4 * 1024 * 1024 };
    const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
    const added = await executeCommand(document, { kind: "createItem", parentId: data.packet.bindings.columns.lead,
      title: "Owner update after maintenance trigger", body: "", values: {
        [data.packet.bindings.fieldIds.company]: "Owner supplied", [data.packet.bindings.fieldIds.role]: "Engineer",
      } }, data.owner);
    if (!added.ok) throw new Error(added.error.message);
    let snapshot: Awaited<ReturnType<typeof ownerSnapshot>>;
    try { snapshot = await ownerSnapshot(added.value.newDoc, data.owner, data.packet); }
    finally { Automerge.free(document); Automerge.free(added.value.newDoc); }
    const remote = await encryptBlindObject(data.packet.blind.scopeId, data.packet.blind.keyEpoch, data.key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: data.packet.workspaceId, ...snapshot })));
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => after < 1
        ? { objects: [{ objectId: await blindObjectId(remote), sequence: 1 }], cursor: 1, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async () => remote, upload: signedReceipt,
    };
    const writes: string[] = [];
    const capped = await AutomationReplica.restore(replica.serialize(), data.automation,
      async value => { writes.push(value); }, transport);
    Reflect.set(capped, "historyUsage", saturated.historyUsage);
    await capped.sync();
    expect(capped.candidates()).toContainEqual(expect.objectContaining({ company: "Owner supplied", role: "Engineer" }));
    expect(JSON.parse(capped.serialize()).blind.cursor).toBe(1);
    expect(capped.managementInspector().describe(reviewOrigin, data.packet.workspaceId, "typed-intake").historyUsage)
      .toEqual({ baselineId: null, admittedChanges: 512, encodedBytes: 4 * 1024 * 1024, archiveRequired: true });
    const beforeWrite = capped.serialize(), writeCount = writes.length;
    await expect(capped.createLead("blocked-until-owner-baseline", { company: "Automation", role: "Engineer" }, {}))
      .rejects.toThrow(/archive older history/i);
    expect(capped.serialize()).toBe(beforeWrite);
    expect(writes).toHaveLength(writeCount);
  });

  it("Given an unchanged Worker snapshot, when replication is repeated, then history accounting remains unchanged", async () => {
    const { automation, packet } = await fixture();
    packet.transport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
      download: async () => { throw new Error("No object should be downloaded"); }, upload: signedReceipt };
    const replica = await AutomationReplica.activate(packet, automation);
    const initialUsage = JSON.parse(replica.serialize()).historyUsage;

    await replica.sync();
    const firstUsage = JSON.parse(replica.serialize()).historyUsage;
    await replica.sync();

    expect(firstUsage).toEqual(initialUsage);
    expect(JSON.parse(replica.serialize()).historyUsage).toEqual(initialUsage);
  });

  it("Given an active epoch 2 Worker with epoch 1 retained, when it pulls an admitted epoch 1 snapshot, then it persists the admission and advances its cursor", async () => {
    const { automation, packet, persisted, key } = await fixture();
    const currentKey = crypto.getRandomValues(new Uint8Array(32));
    const history = { "1": encodeBlindBytes(key) };
    packet.blind = { ...packet.blind, keyEpoch: 2, contentKey: encodeBlindBytes(currentKey), historicalContentKeys: history };
    const locator: AttachmentLocator = { version: 1, blobId: `blake3:${"d".repeat(64)}`,
      transferId: "retained-epoch-transfer", manifestId: "E".repeat(43) };
    const remoteObject = await encryptBlindObject(packet.blind.scopeId, 1, key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
        ...packet.initial, chat: null, attachments: [locator] })));
    const remoteId = await blindObjectId(remoteObject);
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => after < 1
        ? { objects: [{ objectId: remoteId, sequence: 1 }], cursor: 1, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async () => remoteObject,
      upload: signedReceipt,
    };
    packet.transport = transport;
    const replica = await AutomationReplica.activate(packet, automation);
    const writesBeforePull = persisted.length;

    await replica.sync();

    const stored = JSON.parse(replica.serialize());
    expect(stored.attachments).toEqual([locator]);
    expect(stored.blind.cursor).toBe(1);
    expect(persisted.length).toBeGreaterThan(writesBeforePull);
  });

  it.each([
    { name: "missing retained key", epoch: 1, history: undefined, encryptionKey: "old" as const },
    { name: "future epoch", epoch: 3, history: { "1": "old" }, encryptionKey: "future" as const },
    { name: "substituted retained key", epoch: 1, history: { "1": "wrong" }, encryptionKey: "old" as const },
  ])("Given a Worker with $name, when it encounters that remote snapshot, then it rejects before admission persistence or cursor advancement", async scenario => {
    const { automation, packet, persisted, key } = await fixture();
    const wrongKey = crypto.getRandomValues(new Uint8Array(32));
    const futureKey = crypto.getRandomValues(new Uint8Array(32));
    const currentKey = crypto.getRandomValues(new Uint8Array(32));
    const history = scenario.history === undefined ? undefined : {
      "1": scenario.history["1"] === "old" ? encodeBlindBytes(key) : encodeBlindBytes(wrongKey),
    };
    packet.blind = { ...packet.blind, keyEpoch: 2, contentKey: encodeBlindBytes(currentKey),
      ...(history ? { historicalContentKeys: history } : {}) };
    const objectEpoch = scenario.epoch;
    const encryptKey = scenario.encryptionKey === "future" ? futureKey : key;
    const remoteObject = await encryptBlindObject(packet.blind.scopeId, objectEpoch, encryptKey,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
        ...packet.initial, chat: null } )));
    const remoteId = await blindObjectId(remoteObject);
    packet.transport = {
      inventory: async (_access, after) => after < 1
        ? { objects: [{ objectId: remoteId, sequence: 1 }], cursor: 1, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async () => remoteObject,
      upload: signedReceipt,
    };
    const replica = await AutomationReplica.activate(packet, automation);
    const before = replica.serialize();
    const writesBeforePull = persisted.length;

    await expect(replica.sync()).rejects.toThrow();

    expect(replica.serialize()).toBe(before);
    expect(persisted).toHaveLength(writesBeforePull);
  });

  it.each([false, true])("Given a %s typed-contract Worker with retained key history, when it saves and restores, then it uses the history-aware storage binding and v6 state envelope", async typed => {
    const { automation, packet, key } = typed ? await typedFixture() : await fixture();
    const currentKey = crypto.getRandomValues(new Uint8Array(32));
    const history = { "1": encodeBlindBytes(key) };
    packet.blind = { ...packet.blind, keyEpoch: 2, contentKey: encodeBlindBytes(currentKey), historicalContentKeys: history };
    packet.transport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
      download: async () => { throw new Error("No download expected"); }, upload: signedReceipt };
    const replica = await AutomationReplica.activate(packet, automation);
    const serialized = JSON.parse(replica.serialize());

    expect(serialized.version).toBe(6);
    expect(serialized.historyUsage).toMatchObject({ baselineId: null });
    expect(serialized.blind.historicalContentKeys).toEqual(history);
    const binding = JSON.parse(serialized.replication.binding) as unknown[];
    expect(binding).toContainEqual({ historicalContentKeys: history });

    const restored = await AutomationReplica.restore(JSON.stringify(serialized), automation, async () => {}, packet.transport);
    expect(JSON.parse(restored.serialize())).toMatchObject({ version: 6,
      blind: { keyEpoch: 2, contentKey: encodeBlindBytes(currentKey), historicalContentKeys: history } });
  });

  it("Given an active Worker, when a real change is admitted and its event is replayed, then history usage advances once", async () => {
    const { automation, packet, persisted } = await fixture();
    const replica = await AutomationReplica.activate(packet, automation);
    const before = JSON.parse(replica.serialize()).historyUsage as { admittedChanges: number; encodedBytes: number };

    const created = await replica.createLead("history-accounting-event", { company: "Acme", role: "Engineer" }, {});
    expect(created.duplicate).toBe(false);
    const after = JSON.parse(replica.serialize()).historyUsage as { admittedChanges: number; encodedBytes: number };
    expect(after.admittedChanges).toBe(before.admittedChanges + 1);
    expect(after.encodedBytes).toBeGreaterThan(before.encodedBytes);
    expect(after).toMatchObject({ baselineId: null });

    const committed = persisted.at(-1);
    await expect(replica.createLead("history-accounting-event", { company: "Acme", role: "Engineer" }, {}))
      .resolves.toMatchObject({ cardId: created.cardId, duplicate: true });
    expect(replica.serialize()).toBe(committed);
  });

  it("Given an active history budget at its limit, when a new Worker change arrives, then preserve document and event state", async () => {
    const { automation, packet } = await fixture();
    const replica = await AutomationReplica.activate(packet, automation);
    const saturated = { baselineId: null, admittedChanges: 512, encodedBytes: 0 };
    const writes: string[] = [];
    const capped = await AutomationReplica.restore(replica.serialize(), automation,
      async value => { writes.push(value); }, packet.transport);
    Reflect.set(capped, "historyUsage", saturated);
    const before = capped.serialize();
    const candidatesBefore = capped.candidates();

    await expect(capped.createLead("history-budget-blocked", { company: "Acme", role: "Engineer" }, {}))
      .rejects.toThrow(/archive older history/i);

    expect(capped.serialize()).toBe(before);
    expect(writes).toHaveLength(0);
    expect(capped.candidates()).toEqual(candidatesBefore);
  });

  it("Given a remote attachment index, when the Worker pulls, writes, and restarts, then opaque locators persist and advance snapshot revision", async () => {
    const { automation, packet, persisted, key } = await fixture();
    const remote: { object?: Awaited<ReturnType<typeof encryptBlindObject>> } = {};
    let sequence = 0;
    const uploadedSnapshots: Array<{ attachments?: AttachmentLocator[]; objectId: string }> = [];
    let loseNextUpload = false;
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => remote.object && after < sequence
        ? { objects: [{ objectId: await blindObjectId(remote.object), sequence }], cursor: sequence, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async (_access, objectId) => {
        if (!remote.object || objectId !== await blindObjectId(remote.object)) throw new Error("Remote snapshot missing");
        return remote.object;
      },
      upload: async (access, object, requestId) => {
        const plaintext = await decryptBlindObject(object, packet.blind.scopeId, packet.blind.keyEpoch, key);
        uploadedSnapshots.push({ ...(JSON.parse(new TextDecoder().decode(plaintext)) as { attachments?: AttachmentLocator[] }),
          objectId: await blindObjectId(object) });
        if (loseNextUpload) { loseNextUpload = false; throw new Error("Upload receipt lost"); }
        return signedReceipt(access, object, requestId);
      },
    };
    packet.transport = transport;
    const replica = await AutomationReplica.activate(packet, automation);
    const initialRevision = JSON.parse(replica.serialize()).replication.contentRevision as string;
    const locator: AttachmentLocator = { version: 1, blobId: `blake3:${"a".repeat(64)}`,
      transferId: "attachment-transfer-one", manifestId: "B".repeat(43) };
    remote.object = await encryptBlindObject(packet.blind.scopeId, packet.blind.keyEpoch, key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
        ...packet.initial, chat: null, attachments: [locator] })));
    sequence = 1;

    await replica.sync();
    const pulled = JSON.parse(replica.serialize()) as { attachments: AttachmentLocator[]; replication: { contentRevision: string } };
    expect(pulled.attachments).toEqual([locator]);
    expect(pulled.replication.contentRevision).not.toBe(initialRevision);

    loseNextUpload = true;
    await replica.createLead("attachment-index-local-write", { company: "Acme", role: "Engineer" }, {});
    await expect(replica.sync()).rejects.toThrow("Upload receipt lost");
    expect(uploadedSnapshots.at(-1)?.attachments).toEqual([locator]);
    const pendingState = JSON.parse(replica.serialize()) as { replication: { contentRevision: string }; pending: { object: Awaited<ReturnType<typeof encryptBlindObject>> } };
    expect(pendingState.pending.object).toBeDefined();
    const pendingPlaintext = await decryptBlindObject(pendingState.pending.object, packet.blind.scopeId, packet.blind.keyEpoch, key);
    expect((JSON.parse(new TextDecoder().decode(pendingPlaintext)) as { attachments?: AttachmentLocator[] }).attachments).toEqual([locator]);

    const restored = await AutomationReplica.restore(replica.serialize(), automation, async value => { persisted.push(value); }, transport);
    await restored.sync();
    const afterRestart = JSON.parse(restored.serialize()) as { attachments: AttachmentLocator[]; replication: { contentRevision: string } };
    expect(afterRestart.attachments).toEqual([locator]);
    expect(afterRestart.replication.contentRevision).toBe(pendingState.replication.contentRevision);
    expect(uploadedSnapshots.at(-1)?.attachments).toEqual([locator]);
    expect(uploadedSnapshots.at(-1)?.objectId).toBe(uploadedSnapshots.at(-2)?.objectId);
  });

  it("Given a conflicting attachment transfer in a remote snapshot, when the Worker pulls, then it rejects without durable mutation", async () => {
    const { automation, packet, persisted, key } = await fixture();
    const first: AttachmentLocator = { version: 1, blobId: `blake3:${"a".repeat(64)}`,
      transferId: "same-transfer", manifestId: "B".repeat(43) };
    const conflict = { ...first, manifestId: "C".repeat(43) };
    const remoteObject = await encryptBlindObject(packet.blind.scopeId, packet.blind.keyEpoch, key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
        ...packet.initial, chat: null, attachments: [first, conflict] })));
    packet.transport = {
      inventory: async (_access, after) => after === 0
        ? { objects: [{ objectId: await blindObjectId(remoteObject), sequence: 1 }], cursor: 1, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async () => remoteObject,
      upload: signedReceipt,
    };
    const replica = await AutomationReplica.activate(packet, automation);
    const before = replica.serialize();
    const durableWrites = persisted.length;
    await expect(replica.sync()).rejects.toThrow();
    expect(replica.serialize()).toBe(before);
    expect(persisted).toHaveLength(durableWrites);
  });

  it("Given browser-supplied storage metadata, when the Worker pulls and uploads through its real adapter, then requests identify automation without claiming a browser build", async () => {
    const { automation, packet, key } = await fixture();
    delete packet.transport;
    packet.blind.client = "tincanban";
    packet.blind.clientBuild = "f".repeat(40);
    const signer = await receiptSigner();
    packet.blind.servicePublicKey = signer.publicKey;
    const serviceId = signer.serviceId;
    const remote = await encryptBlindObject(packet.blind.scopeId, packet.blind.keyEpoch, key,
      new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
        ...packet.initial, chat: null })));
    let remoteObject = remote;
    let remoteSequence = 1;
    const requests: Array<{ method: string; url: string; headers: Headers }> = [];
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push({ method, url, headers });
      if (new URL(url).pathname.startsWith("/v1/public/boards/")) return new Response(null, { status: 404 });
      if (url.includes("?after=")) {
        const after = Number(new URL(url).searchParams.get("after"));
        return Response.json(after < remoteSequence
          ? { objects: [{ objectId: await blindObjectId(remoteObject), sequence: remoteSequence }], cursor: remoteSequence, hasMore: false }
          : { objects: [], cursor: after, hasMore: false });
      }
      if (method === "GET") return Response.json(remoteObject);
      const object = JSON.parse(String(init?.body));
      const payload = { kind: "blind-storage-receipt" as const, version: 2 as const, serviceId,
        scopeId: packet.blind.scopeId, keyEpoch: packet.blind.keyEpoch, objectId: await blindObjectId(object),
        sequence: 2, policyRevision: packet.blind.policyRevision, requestId: headers.get("X-Rusty-Request-Id")! };
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", signer.pair.privateKey,
        new TextEncoder().encode(`RUSTY/2/${payload.kind}\0${canonicalBlindJson(payload)}`)));
      remoteObject = object;
      remoteSequence += 1;
      return Response.json({ payload, signerKeyId: serviceId, signature: encodeBlindBytes(signature) });
    });
    try {
      const replica = await AutomationReplica.activate(packet, automation);
      await replica.sync();
      expect(requests.map(request => request.method)).toEqual(["GET", "GET", "GET"]);
      expect(new URL(requests.at(-1)!.url).pathname).toBe(`/v1/public/boards/${packet.bindings.boardId}`);
      for (const request of requests) expect(request.headers.get("X-Rusty-Client")).toBe("automation");
      await replica.createLead("header-contract-lead", { company: "Acme", role: "Engineer" }, {});
      await replica.sync();
      const storageRequests = requests.filter(request => !new URL(request.url).pathname.startsWith("/v1/public/boards/"));
      expect(storageRequests.map(request => request.method)).toEqual(["GET", "GET", "GET", "PUT"]);
      expect(new URL(storageRequests.at(-1)!.url).searchParams.has("writerVersion")).toBe(false);
      for (const request of requests) {
        expect(request.headers.get("X-Rusty-Client")).toBe("automation");
        expect(request.headers.get("X-Rusty-Build")).toBeNull();
      }
      expect(storageRequests.at(-1)?.headers.get("X-Rusty-Request-Id")).toMatch(/^[0-9a-f-]{36}$/i);
      expect(JSON.parse(replica.serialize()).pending).toBeUndefined();
    } finally { network.mockRestore(); }
  });

  it.each([false, true])("Given a legacy pending snapshot and changed document=%s, when retrying after upgrade, then old ciphertext completes before newer content uploads", async changed => {
    const { automation, packet, persisted } = await fixture();
    const replica = await AutomationReplica.activate(packet, automation);
    const state = JSON.parse(replica.serialize());
    const legacyPlaintext = new TextEncoder().encode(JSON.stringify({ version: 1, workspaceId: packet.workspaceId,
      document: state.rawDocument, authorization: { version: 1, records: state.authorizations, authority: state.authority }, chat: state.chat }));
    const legacyObject = await encryptBlindObject(packet.blind.scopeId, packet.blind.keyEpoch,
      decodeBlindBytes(packet.blind.contentKey), legacyPlaintext);
    state.pending = { hash: await blindHash(legacyPlaintext), object: legacyObject };
    const uploads: string[] = [];
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
      download: async () => { throw new Error("Unexpected download"); },
      upload: async (access, object, requestId) => { uploads.push(await blindObjectId(object)); return signedReceipt(access, object, requestId); },
    };
    const restored = await AutomationReplica.restore(JSON.stringify(state), automation, async value => { persisted.push(value); }, transport);
    if (changed) await restored.createLead("changed-legacy-pending", { company: "Acme", role: "Engineer" }, {});
    await restored.sync();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toBe(await blindObjectId(legacyObject));
    expect(JSON.parse(restored.serialize()).pending).toBeUndefined();
    await restored.sync();
    expect(uploads).toHaveLength(changed ? 2 : 1);
    if (changed) expect(uploads[1]).not.toBe(await blindObjectId(legacyObject));
  });

  it("Given an unchanged durable snapshot, when Rusty echoes the uploaded object after a restart, then persist only the cursor", async () => {
    const { automation, packet, persisted } = await fixture();
    const objects: Awaited<ReturnType<typeof encryptBlindObject>>[] = [];
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => ({ objects: await Promise.all(objects.slice(after).map(async (object, index) => ({
        objectId: await blindObjectId(object), sequence: after + index + 1,
      }))), cursor: objects.length, hasMore: false }),
      download: async (_access, id) => {
        for (const object of objects) if (await blindObjectId(object) === id) return object;
        throw new Error("Snapshot missing");
      },
      upload: async (access, object, requestId) => { objects.push(object); return signedReceipt(access, object, requestId); },
    };
    packet.transport = transport;
    let replica = await AutomationReplica.activate(packet, automation);
    await replica.sync();
    expect(objects).toHaveLength(1);
    const initialState = JSON.parse(replica.serialize());
    for (let poll = 0; poll < 4; poll++) {
      replica = await AutomationReplica.restore(persisted.at(-1)!, automation, async value => { persisted.push(value); }, transport);
      const before = persisted.length;
      await replica.sync();
      const after = JSON.parse(replica.serialize());
      expect(objects, `Unchanged poll ${poll} must not re-encrypt`).toHaveLength(1);
      expect(after.blind.cursor).toBe(1);
      expect(after.replication.contentRevision).toBe(initialState.replication.contentRevision);
      expect(persisted.length - before).toBe(poll === 0 ? 1 : 0);
      expect(after.rawDocument).toBe(initialState.rawDocument);
      expect(after.chat).toEqual(initialState.chat);
      expect(after.authorizations.map((record: { signed: unknown }) => record.signed))
        .toEqual(initialState.authorizations.map((record: { signed: unknown }) => record.signed));
    }
    await replica.createLead("changed-after-polls", { company: "Acme", role: "Engineer" }, {});
    await replica.sync();
    expect(objects).toHaveLength(2);
    await replica.sync();
    expect(objects).toHaveLength(2);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(packet.grant.payload.automation!.expiresAt + 1);
      await expect(replica.sync()).rejects.toThrow("expired");
      expect(objects).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("Given an owner-authorized snapshot, when a lead and application update are applied, then signed scope admits the same cards", async () => {
    const { automation, packet, persisted } = await fixture();
    packet.initial.chat = { version: 2, capabilities: ["contextual-v2"], messages: [
      { signed: { signature: "opaque-existing-chat-signature", signerKeyId: "device", payload: { kind: "chat-message" } },
        publicKey: "key", certificates: [], authority: {} },
    ], profiles: [], typing: [] };
    const replica = await AutomationReplica.activate(packet, automation);
    expect(JSON.parse(persisted.at(-1)!).chat.messages).toHaveLength(1);
    const created = await replica.createLead("web-event-1", {
      company: "Acme", role: "Backend engineer", jobUrl: "https://jobs.example.test/1", message: "Senior opening",
      sourceText: "Source page and complete Clef probabilities", roleType: "backend", seniority: "senior",
    }, { relevance: "yes", distributions: { job_opportunity: { yes: 0.9, no: 0.05, uncertain: 0.05 } } });
    const lead = replica.candidates().find(candidate => candidate.cardId === created.cardId);
    expect(lead?.columnId).toBe(packet.bindings.columns.lead);
    const moved = await replica.moveCard("mail-event-1", created.cardId, packet.bindings.columns.interview,
      { columnId: packet.bindings.columns.lead, changedAt: lead!.workflow!.changedAt });
    expect(moved.duplicate).toBe(false);
    expect(replica.candidates().find(candidate => candidate.cardId === created.cardId)?.columnId).toBe(packet.bindings.columns.interview);
    expect(persisted.length).toBeGreaterThan(1);
  });

  it("Given malformed chat records, when activating an owner snapshot, then it rejects before persistence", async () => {
    const { automation, packet, persisted } = await fixture();
    const saved = persisted.length;
    packet.initial.chat = { version: 1, messages: [{ signed: { signature: "unsigned-shape" } }], profiles: [], typing: [] };
    await expect(AutomationReplica.activate(packet, automation)).rejects.toThrow("unsigned record");
    expect(persisted).toHaveLength(saved);
  });

  it("Given durable save fails after authoring, when the same event retries, then rejected memory state is rolled back", async () => {
    const { automation, packet } = await fixture();
    let fail = false;
    const originalPersist = packet.persist!;
    packet.persist = async value => {
      if (fail) { fail = false; throw new Error("Durable write failed"); }
      await originalPersist(value);
    };
    const replica = await AutomationReplica.activate(packet, automation);
    fail = true;
    await expect(replica.createLead("persist-retry", { company: "Acme", role: "Engineer" }, { relevance: "yes" }))
      .rejects.toThrow("Durable write failed");
    expect(replica.candidates().some(candidate => candidate.company === "Acme")).toBe(false);
    const retry = await replica.createLead("persist-retry", { company: "Acme", role: "Engineer" }, { relevance: "yes" });
    expect(retry.duplicate).toBe(false);
  });

  it("Given a human moves a card after capture, when synced status automation acts on the stale workflow, then it requires review", async () => {
    const { owner, automation, packet } = await fixture();
    const remote: { object?: Awaited<ReturnType<typeof encryptBlindObject>>; sequence: number } = { sequence: 0 };
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => remote.object && after < remote.sequence
        ? { objects: [{ objectId: await blindObjectId(remote.object), sequence: remote.sequence }], cursor: remote.sequence, hasMore: false }
        : { objects: [], cursor: after, hasMore: false },
      download: async (_access, objectId) => {
        if (!remote.object || objectId !== await blindObjectId(remote.object)) throw new Error("Remote snapshot missing");
        return remote.object;
      },
      upload: signedReceipt,
    };
    packet.transport = transport;
    const replica = await AutomationReplica.activate(packet, automation);
    const created = await replica.createLead("stale-mail-lead", { company: "Acme", role: "Engineer" }, { relevance: "yes" });
    const captured = replica.candidates().find(candidate => candidate.cardId === created.cardId)!;
    await replica.sync();

    const serialized = JSON.parse(replica.serialize()) as { rawDocument: string; authorizations: unknown[] };
    const ownerDocument = Automerge.load(decodeBlindBytes(serialized.rawDocument));
    const moved = await executeCommand(ownerDocument, { kind: "moveEntity", entityId: created.cardId,
      parentId: packet.bindings.columns.rejected }, owner, [...decodeBlindBytes(owner.device.deviceId)]
        .map(byte => byte.toString(16).padStart(2, "0")).join(""));
    if (!moved.ok) throw new Error(`Human fixture move failed: ${moved.error.message}`);
    const changeHash = moved.value.receipt.changeHash;
    const signed = await signEnvelope(owner.privateKeys.devicePrivateKey, {
      kind: "workspace-changes" as const, version: 1 as const, workspaceId: packet.workspaceId,
      hashes: [changeHash], personId: owner.identity.personId, deviceId: owner.device.deviceId,
    }, owner.device.deviceId);
    const remoteChat = packet.initial.chat ?? null;
    const snapshot = { version: 1, workspaceId: packet.workspaceId,
      document: encodeBlindBytes(Automerge.save(moved.value.newDoc)),
      authorization: { version: 1, records: [...serialized.authorizations, { signed,
        publicKey: owner.identity.publicKey, certificates: [owner.certificate], ownerPublicKey: owner.identity.publicKey,
        ownerCertificates: [owner.certificate] }], authority: packet.initial.authorization.authority }, chat: remoteChat };
    remote.object = await encryptBlindObject(packet.blind.scopeId, packet.blind.keyEpoch,
      decodeBlindBytes(packet.blind.contentKey), new TextEncoder().encode(JSON.stringify(snapshot)));
    remote.sequence = 1;
    Automerge.free(ownerDocument);
    Automerge.free(moved.value.newDoc);

    await replica.sync();
    expect(replica.candidates().find(candidate => candidate.cardId === created.cardId)?.columnId)
      .toBe(packet.bindings.columns.rejected);
    await expect(replica.moveCard("stale-mail-event", created.cardId, packet.bindings.columns.interview,
      { columnId: captured.columnId, changedAt: captured.workflow!.changedAt })).rejects.toThrow("workflow changed");
  });

  it("Given a pending encrypted upload, when the Worker restarts, then it persists before upload and retries the same ciphertext", async () => {
    const { automation, packet, persisted } = await fixture();
    let uploadAttempt = 0;
    const uploaded: string[] = [];
    const observedSequences: unknown[] = [];
    const transport: ReplicaTransport = {
      inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
      download: async () => { throw new Error("Unexpected download"); },
      upload: async (...args: unknown[]) => {
        const [accessValue, objectValue, requestIdValue, observedSequence] = args;
        const access = accessValue as Parameters<ReplicaTransport["upload"]>[0];
        const object = objectValue as Parameters<ReplicaTransport["upload"]>[1];
        const requestId = requestIdValue as string;
        const saved = JSON.parse(persisted.at(-1)!) as { pending?: { object: unknown } };
        expect(saved.pending?.object).toEqual(object);
        expect(saved.pending).toMatchObject({ observedSequence: 17 });
        observedSequences.push(observedSequence);
        uploaded.push(await blindObjectId(object));
        uploadAttempt += 1;
        if (uploadAttempt === 1) throw new Error("Response lost after durable save");
        return signedReceipt(access, object, requestId);
      },
    };
    packet.transport = transport;
    const initial = await AutomationReplica.activate(packet, automation);
    const initialState = JSON.parse(initial.serialize()) as { blind: { cursor: number }; replication: { cursor: number } };
    initialState.blind.cursor = 17;
    initialState.replication.cursor = 17;
    const replica = await AutomationReplica.restore(JSON.stringify(initialState), automation,
      async value => { persisted.push(value); }, transport);
    await replica.createLead("web-event-2", { company: "Acme", role: "Engineer" }, { relevance: "yes" });
    await expect(replica.sync()).rejects.toThrow("Response lost");
    const stateAfterLoss = replica.serialize();
    expect(JSON.parse(stateAfterLoss)).toHaveProperty("pending.object");
    expect(JSON.parse(stateAfterLoss).pending.observedSequence).toBe(17);
    const restored = await AutomationReplica.restore(stateAfterLoss, automation, async value => { persisted.push(value); }, transport);
    await restored.sync();
    expect(uploaded[0]).toBe(uploaded[1]);
    expect(observedSequences).toEqual([17, 17]);
    expect(JSON.parse(restored.serialize()).pending).toBeUndefined();
  });
});

it("Given configured workflow settings and plain source text, when intake is authored and restored, then keep settings and exact text without hidden priority output", async () => {
  const { projectWorkspaceSettings } = await import("../../../src/domain/workspaceSettings");
  const { projectItemPriority } = await import("../../../src/domain/priority");
  const { classifyOpportunity } = await import("../src/clef");
  const { hasEntityKind, isItem } = await import("../../../src/domain/model");
  const data = await fixture();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const board = document.entities[data.packet.bindings.boardId];
  if (!hasEntityKind(board, "board")) throw new Error("Missing board");
  const settings = projectWorkspaceSettings(document, board.id);
  const profile = { stack: "Ruby, PostgreSQL", work_profile: "Senior Software Engineer, Product Engineer, AI / Founding Engineer" };
  settings.board.settings = { employee_profile: profile };
  settings.board.priorityPolicy = null;
  const updated = await executeCommand(document, { kind: "updateWorkspaceSettings", settings }, data.owner);
  if (!updated.ok) throw new Error(updated.error.message);
  data.packet.initial = await ownerSnapshot(updated.value.newDoc, data.owner, data.packet);
  Automerge.free(document); Automerge.free(updated.value.newDoc);
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  expect(replica.employeeProfileForRuntime()).toEqual(profile);
  const decision = await classifyOpportunity({ run: async (_model, input) => {
    const request = input as { state: { employee_profile: unknown }; questions: Record<string, { criteria: Record<string, string> }> };
    expect(request.state.employee_profile).toEqual(profile);
    return { answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => {
      const choice = key === "job_opportunity" ? "yes" : key === "role_type" ? "backend" : key === "seniority" ? "senior" : "strong";
      return [key, { type: "choice", choice, confidence: 1,
        probabilities: Object.fromEntries(Object.keys(question.criteria).map(label => [label, label === choice ? 1 : 0])) }];
    })) };
  } }, "Senior product vacancy", replica.employeeProfileForRuntime(), replica.priorityBandsForRuntime());
  const created = await replica.createLead("assessed-intake", { company: "Acme", role: "Senior engineer",
    message: "Long vacancy ".repeat(1000), sourceText: "Long extraction ".repeat(1000) }, decision);
  const restored = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {});
  expect(restored.employeeProfileForRuntime()).toEqual(profile);
  const stored = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(JSON.parse(restored.serialize()).rawDocument));
  try {
    const storedBoard = stored.entities[data.packet.bindings.boardId];
    const item = stored.entities[created.cardId];
    if (!hasEntityKind(storedBoard, "board") || !isItem(item)) throw new Error("Missing authored item");
    expect(projectItemPriority(storedBoard, item)).toBe(item);
    expect(decision.priority.score).toBe(10);
    expect(item.values[data.packet.bindings.fieldIds.sourceText!]).toBe("Long extraction ".repeat(1000));
  } finally { Automerge.free(stored); }
});

it('Given a Worker on an older conflicting branch, when recovery advances beyond that branch, then retain every key candidate and preserve execution rights', async () => {
  const data = await typedFixture()
  const replica = await AutomationReplica.activate(data.packet, data.automation)
  const before = replica.serialize(), stored = JSON.parse(before)
  const { mergeReplicaContentKeyVariants } = await import('../../../src/domain/replicaContentKeys')
  const fresh = () => encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32)))
  const sibling = { ...stored.blind, contentKey: fresh() }
  const newer = { ...stored.blind, ...rotateReplicaContentKeys(stored.blind, fresh()) }
  const target = { ...stored.blind, ...mergeReplicaContentKeyVariants([stored.blind, sibling, newer], fresh()),
    policyRevision: stored.blind.policyRevision + 1, readToken: fresh(), writeToken: fresh() }
  const saves: string[] = []
  await AutomationReplica.rotateStorageCredentials(before, data.automation, target, async value => { saves.push(value) }, () => {})
  const after = JSON.parse(saves[0]!)
  expect(after.version).toBe(6)
  expect(after.blind.keyEpoch).toBe(stored.blind.keyEpoch + 2)
  expect(after.blind.historicalContentKeyVariants[String(stored.blind.keyEpoch)]).toContain(stored.blind.contentKey)
  expect(after.blind.historicalContentKeyVariants[String(stored.blind.keyEpoch)]).toContain(sibling.contentKey)
  expect(after.grant).toEqual(stored.grant)
  expect(after.rawDocument).toBe(stored.rawDocument)
})

it('Given compact history without an independently admitted scope anchor, when activating a Worker, then refuse before fetching archives or persisting state', async () => {
  const data = await typedFixture()
  const persist = vi.fn(async () => {})
  const packet = { ...data.packet, persist, initial: { ...data.packet.initial,
    history: { version: 1, signedJson: encodeBlindBytes(new TextEncoder().encode('{}')), basis: {
      context: { workspaceId: data.packet.workspaceId, historyEpoch: 1, indexId: 'basis-document' }, reference: {}, locatorRoot: {} } } } }
  await expect(AutomationReplica.activate(packet as AutomationActivationPacket, data.automation)).rejects.toThrow(/admitted.*scope authority/i)
  expect(persist).not.toHaveBeenCalled()
})

it("Given unsealed Worker changes, when Owner prepares history, then upload original bytes without renewing authorization", async () => {
  const data = await typedFixture();
  const writes: Array<{ object: unknown; requestId: string | undefined }> = [];
  const transport: ReplicaTransport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("Unexpected history download"); },
    upload: async (access, object, requestId) => { writes.push({ object, requestId }); return signedReceipt(access, object, requestId); } };
  data.packet.transport = transport;
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  await replica.createLead("history-unsealed", { company: "Acme", role: "Engineer" }, {});
  const original = JSON.parse(replica.serialize());
  const genesis = await signEnvelope(data.owner.privateKeys.devicePrivateKey, { kind: "scope-genesis", version: 1,
    scopeId: data.packet.workspaceId, creator: { personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
      certificates: [data.owner.certificate] }, controlEpoch: 1 }, data.owner.device.deviceId);
  const anchor = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] };
  let saved = replica.serialize();
  const inspector = await AutomationReplica.inspectForManagement(saved, data.automation, async next => { saved = next; }, transport);
  const heads = await inspector.prepareHistory(anchor, async () => {});
  expect(heads.length).toBeGreaterThan(0);
  expect(writes).toHaveLength(1);
  const after = JSON.parse(saved);
  expect(after.rawDocument).toBe(original.rawDocument);
  expect(after.grant).toEqual(original.grant);
  expect(after.applied).toEqual(original.applied);
  expect(after.blind.contentKey).toBe(original.blind.contentKey);
  expect(after.pending).toBeUndefined();
  expect(after.scopeAuthoritySnapshot).toEqual(anchor);
  await expect(inspector.verifyHistory("A".repeat(43), heads, async () => {})).rejects.toThrow(/exact requested verified history/);
});

it("Given a prepared history freeze, when retried or another transition arrives, then retain the frozen frontier and block event execution", async () => {
  const integrationId = `history-${crypto.randomUUID().replace(/-/g, "")}`;
  const data = await typedFixture();
  const transport: ReplicaTransport = { inventory: async (_access, after) => ({ objects: [], cursor: after, hasMore: false }),
    download: async () => { throw new Error("Unexpected history download"); },
    upload: async (access, object, requestId) => signedReceipt(access, object, requestId) };
  data.packet.transport = transport;
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const testEnv = reviewEnvironment(integrationId, data.packet.workspaceId, data.packet.bindings);
  const stub = testEnv.AUTOMATION.getByName(integrationId);
  await stub.saveReplicaState(reviewStorageSecret, replica.serialize());
  await runInDurableObject(stub, async instance => {
    setExecutionFixture(instance, "env", testEnv);
    setExecutionFixture(instance, "managementInspectorNow", async () => ({ profile: data.automation,
      inspector: await AutomationReplica.inspectForManagement((await executionFixture(instance).loadReplicaState(reviewStorageSecret))!,
        data.automation, next => executionFixture(instance).saveReplicaState(reviewStorageSecret, next), transport) }));
  });
  const genesis = await signEnvelope(data.owner.privateKeys.devicePrivateKey, { kind: "scope-genesis", version: 1,
    scopeId: data.packet.workspaceId, creator: { personId: data.owner.identity.personId, publicKey: data.owner.identity.publicKey,
      certificates: [data.owner.certificate] }, controlEpoch: 1 }, data.owner.device.deviceId);
  const blind = data.packet.blind;
  const body = { workspaceId: data.packet.workspaceId, definitionId: "typed-intake", executorPersonId: data.automation.identity.personId,
    integrationId, transitionId: crypto.randomUUID(), storage: { origin: blind.origin, scopeId: blind.scopeId,
      keyEpoch: blind.keyEpoch, servicePublicKey: blind.servicePublicKey },
    scopeAuthoritySnapshot: { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] } };
  for (let retry = 0; retry < 2; retry++) {
    const proof = await signedInstanceRequest(data.owner, "prepare-history-baseline", body, integrationId);
    const response = await postAutomationInstance("prepare-history-baseline", proof, body, testEnv);
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    const verified = await verifyAutomationInstanceIdentity(await response.json(), { origin: reviewOrigin,
      workspaceId: body.workspaceId, definitionId: body.definitionId, integrationId, executorPersonId: body.executorPersonId,
      requestNonce: proof.signed.payload.nonce });
    expect(verified.description.historyTransition).toMatchObject({ transitionId: body.transitionId, state: "frozen" });
  }
  const changed = { ...body, transitionId: crypto.randomUUID() };
  const other = await signedInstanceRequest(data.owner, "prepare-history-baseline", changed, integrationId);
  expect((await postAutomationInstance("prepare-history-baseline", other, changed, testEnv)).status).not.toBe(200);
  await runInDurableObject(stub, async (instance, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO events (event_id, source, source_id, body_hash, payload, status, created_at, updated_at, next_attempt_at)
      VALUES ('history-frozen-event', 'website', 'history-frozen-event', ?, 'encrypted-placeholder', 'pending', ?, ?, 0)`, "B".repeat(43), Date.now(), Date.now());
    await instance.alarm();
    expect(ctx.storage.sql.exec<{ status: string; attempt: number }>("SELECT status, attempt FROM events WHERE event_id = 'history-frozen-event'").one())
      .toEqual({ status: "pending", attempt: 0 });
    expect(ctx.storage.sql.exec("SELECT * FROM automation_history_transition WHERE singleton = 1").toArray()).toHaveLength(1);
  });
});

it.each([
  { matches: 1, choice: "follow_up", probability: 0.58, disposition: null },
  { matches: 2, choice: "follow_up", probability: 1, disposition: "no_action" },
  { matches: 1, choice: "unrelated", probability: 1, disposition: "no_action" },
  { matches: 1, choice: "new_opportunity", probability: 0.85, disposition: "opportunity" },
])(
  "Given a job email ($choice, $matches candidates), When processed, Then record a unique follow-up or complete without writing to the board", async ({ matches, choice, probability, disposition }) => {
  const data = await fixture(undefined, true);
  data.packet.transport = capturedRuntimeTransport();
  let replica = await AutomationReplica.activate(data.packet, data.automation);
  const created = await replica.createLead("note-original", { company: "Caspar Health", role: "Senior Backend Engineer", message: "Existing owner notes" }, {});
  if (matches === 2) await replica.createLead("another-note-card", { company: "Caspar Health", role: "Senior Backend Engineer" }, {});
  const before = replica.candidates().find(candidate => candidate.cardId === created.cardId)!;
  const event: Extract<AutomationEvent, { source: "email" }> = { source: "email", receivedAt: "2026-10-28T12:00:00.000Z",
    message: { messageId: "<caspar-follow-up@example.test>", inReplyTo: null, references: [], from: "People <talent@example.test>",
      to: "owner@example.test", subject: "Caspar Health application update", text: "Caspar Health Senior Backend Engineer: we need another week to review your application.",
      date: "2026-10-28T11:59:00.000Z", urls: [], confirmation: false, attachments: [] }, rawMime: encodeBlindBytes(new TextEncoder().encode("original-note-email")) };
  const decision = { event: "uncertain", distributions: { application_event: { type: "choice", choice, confidence: 1,
    probabilities: Object.fromEntries(["new_opportunity", "applied", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"].map(label =>
      [label, label === choice ? probability : label === "uncertain" ? 1 - probability : 0])) } },
    model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION };
  const stub = (env as WorkerEnv).AUTOMATION.getByName(`email-note-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (_instance, ctx) => {
    const coordinator = new ExecutionCoordinator(ctx, { INTEGRATIONS_JSON: "[]", EVENT_STORAGE_SECRET: reviewStorageSecret,
      AI: { run: async () => { throw new Error("Frozen email classification must be reused"); } } });
    Reflect.set(coordinator, "refreshReplica", async () => replica);
    ctx.storage.sql.exec("INSERT INTO automation_registration (singleton, owner_id, workspace_id, integration_id) VALUES (1, 'owner', ?, ?)", data.packet.workspaceId, ctx.id.name!);
    const input = { integrationId: ctx.id.name!, sourceEventId: "N".repeat(43), idempotencyKey: await blindHash(new TextEncoder().encode("original-note-email")), event,
      classification: { status: "review", reason: "No status change", source: { type: "email", receivedAt: event.receivedAt, messageId: event.message.messageId }, decision } };
    await coordinator.enqueueItemCommand(input);
    await coordinator.alarm();
    const readNotes = () => {
      const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(JSON.parse(replica.serialize()).rawDocument));
      try { const item = document.entities[created.cardId]; if (!isItem(item)) throw new Error("Card missing"); return String(item.values[data.packet.bindings.fieldIds.notes!]); }
      finally { Automerge.free(document); }
    };
    if (disposition) {
      expect(coordinator.getItemCommandResult(input.sourceEventId, ctx.id.name!)).toMatchObject({ status: "completed", result: { disposition } });
      if (disposition === "opportunity") {
        expect(coordinator.getItemCommandResult(input.sourceEventId, ctx.id.name!)).toMatchObject({
          result: { reason: expect.stringContaining(event.message.subject) },
        });
      }
      expect(readNotes()).toBe("Existing owner notes");
      await ctx.storage.deleteAlarm();
      return;
    }
    expect(coordinator.getItemCommandResult(input.sourceEventId, ctx.id.name!)).toMatchObject({ status: "applied", result: { action: { kind: "noted-application", cardId: created.cardId } } });
    const notes = readNotes();
    expect(notes).toContain("Existing owner notes");
    expect(notes).toContain(event.message.subject);
    expect(notes).toContain(event.message.text);
    expect(renderMarkdown(notes)).not.toContain("reflux-email:");
    expect(renderMarkdown(notes)).not.toContain("reflux-delivery:");
    expect(replica.candidates().find(candidate => candidate.cardId === created.cardId)?.workflow).toEqual(before.workflow);
    replica = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, data.packet.transport);
    expect(await replica.appendEmailNote(input.sourceEventId, created.cardId, event.message)).toMatchObject({ duplicate: true });
    expect(readNotes()).toBe(notes);
    expect(await replica.appendEmailNote("another-delivery", created.cardId, { ...event.message, messageId: "<forwarded-again@example.test>" })).toMatchObject({ duplicate: true });
    expect(readNotes().split(event.message.text)).toHaveLength(2);
    await ctx.storage.deleteAlarm();
  });
});

it("Given a referenced interview without explicit role or original evidence When processing Then keep review instead of reporting a note as a completed transition", async () => {
  const data=await fixture(undefined,true);
  data.packet.transport=capturedRuntimeTransport();
  const replica=await AutomationReplica.activate(data.packet,data.automation);
  const card=await replica.createLead("review-original",{company:"Caspar Health",role:"Senior Backend Engineer",message:"Existing notes",messageIds:["<earlier@example.test>"]},{});
  const before=replica.candidates().find(candidate=>candidate.cardId===card.cardId)!;
  const event:Extract<AutomationEvent,{source:"email"}>={source:"email",receivedAt:"2026-11-05T08:00:00Z",rawMime:encodeBlindBytes(new TextEncoder().encode("Invitation")),
    message:{messageId:"<new@example.test>",inReplyTo:"<earlier@example.test>",references:["<earlier@example.test>"],from:"hr@example.test",to:"owner@example.test",subject:"Caspar Health update",text:"We invite you to an interview.",date:"2026-11-05T08:00:00Z",urls:[],confirmation:false,attachments:[]}};
  const decision={event:"interview",distributions:{application_event:{type:"choice",choice:"interview",confidence:1,probabilities:Object.fromEntries(["new_opportunity","applied","interview","rejected","offer","follow_up","unrelated","uncertain"].map(label=>[label,label==="interview"?1:0]))}},model:CLEF_MODEL,policyVersion:APPLICATION_EVENT_POLICY_VERSION};
  const stub=(env as WorkerEnv).AUTOMATION.getByName(`intake-review-${crypto.randomUUID()}`);
  await runInDurableObject(stub,async(_instance,ctx)=>{
    const coordinator=new ExecutionCoordinator(ctx,{INTEGRATIONS_JSON:"[]",EVENT_STORAGE_SECRET:reviewStorageSecret,AI:{run:async()=>{throw new Error("Retained classification must be reused");}}});
    Reflect.set(coordinator,"refreshReplica",async()=>replica);
    ctx.storage.sql.exec("INSERT INTO automation_registration(singleton,owner_id,workspace_id,integration_id) VALUES(1,'owner',?,?)",data.packet.workspaceId,ctx.id.name!);
    const id="Q".repeat(43);
    await coordinator.enqueueItemCommand({integrationId:ctx.id.name!,sourceEventId:id,idempotencyKey:await blindHash(new TextEncoder().encode("Invitation")),event,classification:{status:"review",reason:"Invitation",source:{type:"email",receivedAt:event.receivedAt,messageId:event.message.messageId},decision}});
    await coordinator.alarm();
    expect(coordinator.getItemCommandResult(id,ctx.id.name!)).toMatchObject({status:"review",result:{reason:"Original posting evidence is missing or unavailable; choose an application"}});
    expect(replica.appliedForRuntime(id)).toBeUndefined();
    expect(replica.candidates().find(candidate=>candidate.cardId===card.cardId)?.workflow).toEqual(before.workflow);
    await ctx.storage.deleteAlarm();
  });
});

it.each(["interview", "rejection"] as const)("Given an explicit %s for an Applied card with an attached document When intake runs and restarts Then move through the process once and preserve the document", async kind => {
  const data = await fixture(undefined, true);
  const cardId = crypto.randomUUID();
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(data.packet.initial.document));
  const created = await executeCommand(document, { kind: "createItem", id: cardId, parentId: data.packet.bindings.columns.applied!,
    title: "Caspar Health — Senior Backend Engineer", body: "Vacancy", values: {
      [data.packet.bindings.fieldIds.company]: "Caspar Health", [data.packet.bindings.fieldIds.role]: "Senior Backend Engineer" } }, data.owner);
  if (!created.ok) throw new Error(created.error.message);
  const attached = await executeCommand(created.value.newDoc, { kind: "addDocument", itemId: cardId, documentKind: "note",
    title: "Application submitted", format: "markdown", content: "Original application evidence" }, data.owner);
  if (!attached.ok) throw new Error(attached.error.message);
  data.packet.initial = await ownerSnapshot(attached.value.newDoc, data.owner, data.packet);
  const attachment = Object.values(attached.value.newDoc.entities).find(entity => entity.kind === "document")!;
  Automerge.free(document); Automerge.free(created.value.newDoc); Automerge.free(attached.value.newDoc);
  data.packet.transport = capturedRuntimeTransport();
  let replica = await AutomationReplica.activate(data.packet, data.automation);
  const date = new Date(Date.now() + 1000).toISOString();
  const text = kind === "rejection"
    ? "We decided to proceed with other candidates.\n\nOn Monday Recruiting wrote:\n> Thank you for applying for Senior Backend Engineer at Caspar Health."
    : "Caspar Health invites you to interview for Senior Backend Engineer.";
  const event: Extract<AutomationEvent, { source: "email" }> = { source: "email", receivedAt: date, rawMime: encodeBlindBytes(new TextEncoder().encode(text)),
    message: { messageId: `<${kind}@example.test>`, inReplyTo: kind === "rejection" ? "<receipt@example.test>" : null,
      references: kind === "rejection" ? ["<receipt@example.test>"] : [], from: "hr@example.test", to: "owner@example.test",
      subject: kind === "rejection" ? "Re: Thanks for applying to Caspar Health!" : "Caspar Health — Senior Backend Engineer", text, date, urls: [], confirmation: false, attachments: [] } };
  const label = kind === "rejection" ? "rejected" : kind;
  const decision = { event: kind, distributions: { application_event: { type: "choice", choice: label, confidence: 1,
    probabilities: Object.fromEntries(["new_opportunity", "applied", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"].map(value => [value, value === label ? 1 : 0])) } }, model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION };
  const stub = (env as WorkerEnv).AUTOMATION.getByName(`explicit-transition-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (_instance, ctx) => {
    const coordinator = new ExecutionCoordinator(ctx, { INTEGRATIONS_JSON: "[]", EVENT_STORAGE_SECRET: reviewStorageSecret,
      AI: { run: async () => { throw new Error("Retained classification must be reused"); } } });
    Reflect.set(coordinator, "refreshReplica", async () => replica);
    ctx.storage.sql.exec("INSERT INTO automation_registration(singleton,owner_id,workspace_id,integration_id) VALUES(1,'owner',?,?)", data.packet.workspaceId, ctx.id.name!);
    const id = "P".repeat(43);
    const input = { integrationId: ctx.id.name!, sourceEventId: id, idempotencyKey: await blindHash(new TextEncoder().encode(text)), event,
      classification: { status: "review", reason: "Retained classification", source: { type: "email", receivedAt: date, messageId: event.message.messageId }, decision } };
    await coordinator.enqueueItemCommand(input);
    await coordinator.alarm();
    const columnId = kind === "interview" ? data.packet.bindings.columns.interview : data.packet.bindings.columns.rejected;
    expect(coordinator.getItemCommandResult(id, ctx.id.name!)).toMatchObject({ status: "applied", result: { action: { kind: "moved-application", cardId, columnId } } });
    expect(replica.candidates().find(candidate => candidate.cardId === cardId)?.columnId).toBe(columnId);
    const persisted = JSON.parse(replica.serialize());
    const after = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(persisted.rawDocument));
    expect(after.entities[attachment.id]).toEqual(attachment);
    Automerge.free(after);
    replica = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, data.packet.transport);
    expect(await coordinator.enqueueItemCommand(input)).toMatchObject({ duplicate: true, status: "applied" });
    expect(replica.appliedForRuntime(id)).toMatchObject({ kind: "move", cardId, columnId });
    await ctx.storage.deleteAlarm();
  });
});

const applicationReceipts = [
  { provider: "company in subject", company: "Example Labs", title: "Software Engineer, Internal Tools",
    subject: "Thank you for your application to Example Labs, Alex!",
    text: "Thanks you for your application to the Software Engineer, Internal Tools position. We really appreciate your interest in joining Example Labs!" },
  { provider: "inline role", company: "Example GmbH", title: "Platform Developer (f/m/x)",
    subject: "We received your application for a position at Example GmbH",
    text: "You have successfully submitted your application for this position: Platform Developer (f/m/x) We will review your qualifications shortly." },
  { provider: "company and role in subject", company: "Example & Co", title: "Backend Engineer - Platform (f/m/d)",
    subject: "Thank you for applying to Example & Co as Backend Engineer - Platform (f/m/d)",
    text: "Thank you for your interest in joining our awesome team! We have received your application." },
  { provider: "bilingual Personio", company: "Example Health", title: "Lead Software Engineer, Ruby on Rails (m/w/d)",
    subject: "Deine Bewerbung bei Example Health / Your application to Example Health",
    text: "Vielen Dank für deine Bewerbung auf unsere Stelle als Lead Software Engineer, Ruby on Rails (m/w/d). Wir freuen uns.\n\nThank you for applying to our position as Lead Software Engineer, Ruby on Rails (m/w/d). We appreciate your interest in Example Health." },
];

it.each(applicationReceipts.flatMap(receipt => [
  { existing: 0, applied: true, role: true }, { existing: 1, applied: true, role: true }, { existing: 2, applied: true, role: true },
  { existing: 0, applied: false, role: true }, { existing: 0, applied: true, role: false },
].map(scenario => ({ ...receipt, ...scenario }))))(
  "Given a $provider application receipt with $existing matching cards, Applied scope $applied, role $role and no posting page, When processed and redelivered, Then create once, append notes, or review ambiguity", async ({ provider, company, title, subject, text: receiptText, existing, applied, role }) => {
  const data = await typedFixture(undefined, true, 2, applied);
  data.packet.transport = capturedRuntimeTransport();
  let replica = await AutomationReplica.activate(data.packet, data.automation);
  const unrelated = provider === "bilingual Personio" ? await replica.createLead("other-vacancy-at-employer",
    { company, role: "Security Engineer", source: { origin: "website" } }, {}) : undefined;
  const otherCount = unrelated ? 1 : 0;
  for (let index = 0; index < existing; index++) await replica.createLead(`receipt-existing-${index}`,
    { company, role: title, source: { origin: "website" } }, {});
  const text = role ? receiptText + "\n\n" + "Full receipt detail. ".repeat(450).trim() : `Your application has been received. Thank you for your interest in joining ${company}!`;
  const date = new Date(Date.now() + 1000).toISOString();
  const event: Extract<AutomationEvent, { source: "email" }> = { source: "email", receivedAt: date, rawMime: encodeBlindBytes(new TextEncoder().encode(text)),
    message: { messageId: "<application-receipt@example.test>", inReplyTo: null, references: [], from: "Recruiting <no-reply@example.test>", to: "owner@example.test",
      subject: role ? subject : `Your application at ${company}`, text, date, urls: [], confirmation: false, attachments: [] } };
  const decision = { event: "applied", distributions: { application_event: { type: "choice", choice: "applied", confidence: 1,
    probabilities: Object.fromEntries(["new_opportunity", "applied", "interview", "rejected", "offer", "follow_up", "unrelated", "uncertain"].map(label => [label, label === "applied" ? 1 : 0])) } },
    model: CLEF_MODEL, policyVersion: APPLICATION_EVENT_POLICY_VERSION };
  const stub = (env as WorkerEnv).AUTOMATION.getByName(`email-new-application-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (_instance, ctx) => {
    const coordinator = new ExecutionCoordinator(ctx, { INTEGRATIONS_JSON: "[]", EVENT_STORAGE_SECRET: reviewStorageSecret, AI: { run: async () => { throw new Error("Reuse classification"); } } });
    Reflect.set(coordinator, "refreshReplica", async () => replica);
    ctx.storage.sql.exec("INSERT INTO automation_registration (singleton, owner_id, workspace_id, integration_id) VALUES (1, 'owner', ?, ?)", data.packet.workspaceId, ctx.id.name!);
    const input = { integrationId: ctx.id.name!, sourceEventId: "A".repeat(43), idempotencyKey: await blindHash(new TextEncoder().encode(text)), event,
      classification: { status: "review", reason: "Application received", source: { type: "email", receivedAt: event.receivedAt, messageId: event.message.messageId }, decision } };
    await coordinator.enqueueItemCommand(input);
    await coordinator.alarm();
    const outcome = coordinator.getItemCommandResult(input.sourceEventId, ctx.id.name!);
    if (existing > 1 || !applied || !role) {
      expect(outcome).toMatchObject({ status: "review" });
      if (!applied) expect(outcome).toMatchObject({ result: { reason: "Creating an application receipt requires an approved Applied column" } });
      expect(replica.candidates()).toHaveLength(existing + otherCount);
    } else {
      expect(outcome).toMatchObject({ status: "applied", result: { action: { kind: existing ? "moved-application" : "created-lead" } } });
      expect(replica.candidates()).toHaveLength(1 + otherCount);
      const card = replica.candidates().find(candidate => candidate.cardId !== unrelated?.cardId)!;
      if (!existing) {
        expect(card).toMatchObject({ company, role: title, columnId: data.packet.bindings.columns.applied });
        expect(card.sources).toHaveLength(1);
        expect(card.sources![0]!.observation).toMatchObject({ origin: "email", status: "unavailable" });
      }
      const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(JSON.parse(replica.serialize()).rawDocument));
      const item = document.entities[card.cardId];
      if (!isItem(item)) throw new Error("Application card missing");
      expect(String(item.values[data.packet.bindings.fieldIds.notes!])).toContain(text);
      expect(String(item.values[data.packet.bindings.fieldIds.notes!])).toContain(event.message.from);
      Automerge.free(document);
      replica = await AutomationReplica.restore(replica.serialize(), data.automation, async () => {}, data.packet.transport);
      await coordinator.enqueueItemCommand({ ...input, sourceEventId: "B".repeat(43), event: { ...event, message: { ...event.message, messageId: "<second-forward@example.test>" } },
        classification: { ...input.classification, source: { ...input.classification.source, messageId: "<second-forward@example.test>" } } });
      await coordinator.alarm();
      expect(coordinator.getItemCommandResult("B".repeat(43), ctx.id.name!)).toMatchObject({ status: "applied", result: { action: { kind: "noted-application", cardId: card.cardId } } });
      expect(replica.candidates()).toHaveLength(1 + otherCount);
    }
    if (unrelated) expect(replica.candidates().find(candidate => candidate.cardId === unrelated.cardId)?.columnId).toBe(data.packet.bindings.columns.lead);
    await ctx.storage.deleteAlarm();
  });
});

it("Given job email notes without an approved Notes binding, When recording a message, Then keep the card unchanged for review", async () => {
  const data = await fixture();
  data.packet.workspaceMirror = true;
  delete data.packet.bindings.fieldIds.notes;
  data.packet.grant = await createAutomationWorkspaceGrant(data.owner, data.packet.workspaceId, data.automation.identity.personId,
    { ...data.packet.grant.payload.automation!, fieldIds: Object.values(data.packet.bindings.fieldIds) });
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const created = await replica.createLead("no-notes-card", { company: "Acme", role: "Engineer" }, {});
  const before = replica.serialize();
  const mail = { messageId: "<no-notes@example.test>", inReplyTo: null, references: [], from: "hr@example.test", to: "owner@example.test",
    subject: "Acme Engineer update", text: "Your application is still being reviewed.", date: "2026-10-28T12:00:00.000Z", urls: [], confirmation: false, attachments: [] };
  expect(await replica.appendEmailNote("no-notes-event", created.cardId, mail)).toMatchObject({ review: expect.stringMatching(/approved Notes field/) });
  expect(replica.serialize()).toBe(before);
});

it("Given existing email text in job notes and a failed durable save, When retrying the delivery, Then preserve notes and author one confirmed delivery", async () => {
  const data = await fixture();
  data.packet.workspaceMirror = true;
  let fail = false;
  const persist = data.packet.persist!;
  data.packet.persist = async value => { if (fail) { fail = false; throw new Error("Note commit failed"); } await persist(value); };
  const replica = await AutomationReplica.activate(data.packet, data.automation);
  const text = "Acme Engineer: we will respond next week.";
  const created = await replica.createLead("existing-email-card", { company: "Acme", role: "Engineer", message: text }, {});
  const before = replica.serialize();
  const mail = { messageId: "<existing@example.test>", inReplyTo: null, references: [], from: "hr@example.test", to: "owner@example.test",
    subject: "Acme Engineer update", text, date: "2026-10-28T12:00:00.000Z", urls: [], confirmation: false, attachments: [] };
  fail = true;
  await expect(replica.appendEmailNote("note-commit-event", created.cardId, mail)).rejects.toThrow("Note commit failed");
  expect(replica.serialize()).toBe(before);
  expect(await replica.appendEmailNote("note-commit-event", created.cardId, mail)).toMatchObject({ duplicate: true });
  const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(JSON.parse(replica.serialize()).rawDocument));
  try { const item = document.entities[created.cardId]; if (!isItem(item)) throw new Error("Card missing");
    expect(String(item.values[data.packet.bindings.fieldIds.notes!]).split(text)).toHaveLength(2); }
  finally { Automerge.free(document); }
  expect(replica.appliedForRuntime("note-commit-event")?.changeHash).toMatch(/^[a-f0-9]{64}$/);
});
