import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserNode, initSync } from "@meta-uber/mesh-transport/transport-wasm";
import { evaluateWorkspace, initSync as initPolicy } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
import { meshNetworkConnection } from "@meta-uber/mesh-transport";
import { profileFromIdentitySeedForDevice } from "@meta-uber/mesh-identity";
import { BrowserWorkspaceRuntime, createPeerAdvertisement } from "@meta-uber/mesh-workspace";
import * as Automerge from "@automerge/automerge/slim";
import automerge from "@automerge/automerge/automerge.wasm";
import policy from "../../../src/vendor/browser-policy/tincanban_browser_policy_bg.wasm";
import transport from "../../../vendor/meta-mesh/packages/mesh-transport/transport-wasm/meta_mesh_bg.wasm";
import { initializePolicyBrowserRuntime, meshIngressBudgetProfile } from "../../../src/iroh";
import { createAutomationMembershipGrant } from "../../../src/product-replica/automationGrant";
import { recordGenesisAuthority } from "../../../src/sync/changeAuthorization";
import { bootstrapIdentity } from "../../../src/domain/identity";
import { createWorkspaceDoc } from "../../../src/test/boardFixture";
import type { AutomationMeshStore } from "../../../workers/automation/src/replica";
import { dialWorkspacePeer, withAutomationMeshPeer } from "../src/meshTransport";

const relay = process.env.TINCANBAN_E2E_IROH_RELAY_ORIGIN;
const seed = () => crypto.getRandomValues(new Uint8Array(32));

test("Given a reachable Mesh peer, the Reflux runtime can use the board's configured relay", {
  skip: !relay, timeout: 15_000,
}, async () => {
  initSync({ module: transport });
  const remote = await BrowserNode.start(seed(), [relay!]);
  try {
    await remote.waitForRelayUrl();
    const inbox = await remote.accept();
    const receive = inbox.accept().then(async connection => {
      assert.ok(connection);
      const stream = await connection.acceptStream();
      const received = await stream.read(64);
      await stream.send(received);
      await stream.closeSend();
      return received;
    });
    const peer = await dialWorkspacePeer({ endpoint: remote.endpointId, relayUrl: relay! }, seed());
    try {
      const stream = await peer.connection.openStream();
      const payload = new TextEncoder().encode("workspace sync");
      await stream.send(payload);
      await stream.closeSend();
      assert.deepEqual(await receive, payload);
      assert.deepEqual(await stream.readRaw?.(64), payload);
    } finally { await peer.close(); }
  } finally { await remote.close("Mesh transport acceptance complete"); }
});

test("A freshly approved Reflux participant reads the shared workspace and retains it across restart", {
  skip: !relay, timeout: 15_000,
}, async () => {
  initPolicy({ module: policy });
  await initializePolicyBrowserRuntime();
  await Automerge.initializeWasm(automerge as unknown as Uint8Array);
  const owner = await bootstrapIdentity("Owner");
  const participant = await profileFromIdentitySeedForDevice(seed(), "Reflux", seed());
  const workspaceId = "automation-workspace";
  const ownerAuthority = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] };
  const authority = { currentOwner: ownerAuthority, genesisOwner: ownerAuthority, currentEpoch: 1, genesisEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], departures: [], deviceRevocations: [] };
  const document = Automerge.from(createWorkspaceDoc(workspaceId, "Applications", owner.identity.personId, "job-search"));
  const board = Object.values(document.entities).find(entity => entity.kind === "board")!;
  const bindings = board.preset!.bindings;
  const grant = await createAutomationMembershipGrant(owner, { workspaceId, personId: participant.identity.personId, scope: {
    version: 1, membership: { version: 1, definitionId: "job-hunt" }, boardId: board.id,
    columns: { lead: bindings["status.lead"]!, interview: bindings["status.interview"]!, rejected: bindings["status.rejected"]! },
    fieldIds: [bindings["field.company"]!],
  } });
  const [proof] = await recordGenesisAuthority(document, owner);
  const [change] = Automerge.getAllChanges(document);
  let retained: Awaited<ReturnType<AutomationMeshStore["checkpoint"]["read"]>>;
  initSync({ module: transport });
  const remote = await BrowserNode.start(seed(), [relay!]);
  try {
    await remote.waitForRelayUrl();
    const inbox = await remote.accept();
    const peer = await createPeerAdvertisement(owner, workspaceId, remote.endpointId);
    const handshake = { workspaceId, peer, capabilities: ["iroh-gossip-v1", "automerge-sync-v1", "device-revocation-v1"] };
    const store: AutomationMeshStore = {
      checkpoint: {
        read: async () => retained,
        async compareAndSet(revision, bytes) {
          if ((retained?.revision ?? 0) !== revision) return false;
          retained = { revision: crypto.randomUUID(), bytes };
          return true;
        },
      },
      read: async () => Automerge.save(document),
      readProofs: async () => [proof!],
      async applyProjection(bytes) {
        const view = Automerge.load<{ title: string }>(bytes);
        try { assert.equal(view.title, "Applications"); } finally { Automerge.free(view); }
      },
      ensureCurrent: () => {},
    };
    let checkpoint: typeof retained;
    const runtime = new BrowserWorkspaceRuntime({
      workspace: workspaceId, handshake: () => handshake, policy: { evaluateWorkspace },
      config: { localDevice: owner.device.deviceId, localPerson: owner.identity.personId, localAccessEpoch: 1 },
      initialSnapshot: { empty: { workspaceId, genesisOwner: ownerAuthority, genesisEpoch: 1,
        expectedCurrentOwner: ownerAuthority, document: [] } },
      storage: {
        read: async () => checkpoint,
        async compareAndSet(revision, bytes) {
          if ((checkpoint?.revision ?? 0) !== revision) return false;
          checkpoint = { revision: crypto.randomUUID(), bytes };
          return true;
        },
      },
      blobs: { readRange: async () => undefined, putStream: async () => { throw new Error("Unexpected attachment"); } },
      connect: async () => { throw new Error("Unexpected outbound connection"); },
    });
    await runtime.commitSignedChange(change!, proof!);
    async function serve() {
      const incoming = await inbox.accept();
      assert.ok(incoming);
      const connection = meshNetworkConnection(incoming, meshIngressBudgetProfile());
      try {
        await runtime.receivePeer(connection);
        await runtime.receivePeer(connection);
      } finally { await connection.close(); }
    }
    const input = { workspaceId, peer, relayUrl: relay!, authority, profile: participant, grant };
    await Promise.all([serve(), withAutomationMeshPeer(input, store, async () => {})]);
    assert.ok(retained?.bytes);
    await Promise.all([serve(), withAutomationMeshPeer(input, store, async link => {
      const receipt = await link.publish();
      assert.equal(receipt.peerDeviceId, owner.device.deviceId);
    })]);
  } finally {
    await remote.close("Mesh admission acceptance complete");
    Automerge.free(document);
  }
});
