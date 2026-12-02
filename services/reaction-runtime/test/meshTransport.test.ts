import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserNode, initSync } from "@meta-uber/mesh-transport/transport-wasm";
import { initSync as initPolicy, WasmMeshAuthenticatedSessions } from "@meta-uber/mesh-transport/wasm";
import { meshNetworkConnection } from "@meta-uber/mesh-transport";
import { MeshHandshakeCodec } from "@meta-uber/mesh-runtime";
import { profileFromIdentitySeedForDevice } from "@meta-uber/mesh-identity";
import { createPeerAdvertisement } from "@meta-uber/mesh-workspace";
import * as Automerge from "@automerge/automerge/slim";
import automerge from "@automerge/automerge/automerge.wasm";
import policy from "../../../vendor/meta-mesh/packages/mesh-transport/wasm/policy/meta_mesh_policy_bg.wasm";
import transport from "../../../vendor/meta-mesh/packages/mesh-transport/transport-wasm/meta_mesh_bg.wasm";
import { initializePolicyBrowserRuntime, meshIngressBudgetProfile } from "../../../src/iroh";
import { createAutomationMembershipGrant } from "../../../src/product-replica/automationGrant";
import { liveAutomergeWorkspaceSync, type LiveWorkspaceSync, type WorkspaceSetStore } from "../../../src/sync/workspaceSet";
import { createWorkspaceDoc } from "../../../src/test/boardFixture";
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

test("Given a standing automation member, when it dials a workspace peer, then reconcile current data and confirm durable delivery", {
  skip: !relay, timeout: 15_000,
}, async () => {
  initPolicy({ module: policy });
  await initializePolicyBrowserRuntime();
  await Automerge.initializeWasm(automerge as unknown as Uint8Array);
  const owner = await profileFromIdentitySeedForDevice(seed(), "Owner", seed());
  const participant = await profileFromIdentitySeedForDevice(seed(), "Reflux", seed());
  const workspaceId = "automation-workspace";
  const secret = crypto.randomUUID();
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
  const bytes = Automerge.save(document);
  const newer = Automerge.change(document, draft => { draft.title = "Current peer copy"; });
  let remoteBytes = Automerge.save(newer);
  let localBytes = bytes;
  Automerge.free(newer);
  initSync({ module: transport });
  const remote = await BrowserNode.start(seed(), [relay!]);
  let remoteLive: LiveWorkspaceSync | undefined;
  try {
    await remote.waitForRelayUrl();
    const inbox = await remote.accept();
    const peer = await createPeerAdvertisement(owner, workspaceId, remote.endpointId);
    const codec = new MeshHandshakeCodec();
    const remoteAdmitted = inbox.accept().then(async incoming => {
      assert.ok(incoming);
      const connection = meshNetworkConnection(incoming, meshIngressBudgetProfile());
      const stream = await connection.acceptStream();
      const request = codec.readRequest(await stream.read(), secret, workspaceId);
      const sessions = new WasmMeshAuthenticatedSessions();
      try {
        const admitted = sessions.admit(request, { workspaceId, genesisOwner: ownerAuthority, genesisEpoch: 1,
          expectedCurrentOwner: ownerAuthority, document: Array.from(bytes), ownershipTransfers: [], successionClaims: [],
          revocations: [], deviceRevocations: [], departures: [] }, connection.remoteEndpointId!, Date.now());
        await stream.send(codec.encodeResponse(secret, { workspaceId, peer, revocations: [], ownershipTransfers: [],
          successionVotes: [], successionClaims: [], capabilities: [...codec.capabilities(), "causal-write-admission-v1"] }));
        await stream.closeSend();
        remoteLive = liveAutomergeWorkspaceSync(connection, secret, {
          read: async () => remoteBytes, merge: async (_id, value) => { remoteBytes = value; }, activate: async () => {},
        }, workspaceId, owner.device.deviceId, participant.device.deviceId);
        void remoteLive.done.catch(() => {});
        return admitted;
      } finally { sessions.free(); }
    });
    const store: WorkspaceSetStore = {
      read: async () => localBytes, merge: async (_id, value) => { localBytes = value; }, activate: async () => {},
    };
    await withAutomationMeshPeer({ workspaceId, secret, peer, relayUrl: relay!, authority, document: bytes, profile: participant, grant }, store, async link => {
      assert.equal((await remoteAdmitted).role, "automation");
      const current = Automerge.load<{ title: string }>(localBytes);
      let edited = current;
      try {
        assert.equal(current.title, "Current peer copy");
        edited = Automerge.change(current, draft => { draft.title = "Durably delivered"; });
        localBytes = Automerge.save(edited);
      } finally { Automerge.free(edited); }
      await link.publish();
      assert.deepEqual(remoteBytes, localBytes);
    });
  } finally {
    await remoteLive?.close().catch(() => {});
    await remote.close("Mesh admission acceptance complete");
  }
});
