import { meshNetworkConnection } from "@meta-uber/mesh-transport";
import { MeshBlobStore } from "@meta-uber/mesh-blob";
import { MemoryMeshStore } from "@meta-uber/mesh-browser-store";
import { BrowserNode, WasmIngressBudgetProfile, initSync } from "@meta-uber/mesh-transport/transport-wasm";
import { BrowserWorkspaceRuntime, createPeerAdvertisement, workspacePeerCapabilities, type AutomationMembershipGrant,
  type WorkspaceMemberBundle } from "@meta-uber/mesh-workspace";
import type { LocalProfile } from "../../../src/domain/identity";
import { canonicalizeJson } from "../../../src/domain/identityCrypto";
import type { AutomationMeshConnection } from "../../../src/domain/automationMeshConnection";
import type { WorkspaceWriteAuthorityEvidence } from "../../../src/product-replica";
import { ownerHistorySnapshotRouting } from "../../../src/product-replica";
import type { AutomationMeshStore } from "../../../workers/automation/src/replica";
import { initializePolicyBrowserRuntime } from "../../../src/iroh";
import { evaluateWorkspace, initSync as initPolicy } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
import policy from "../../../src/vendor/browser-policy/tincanban_browser_policy_bg.wasm";
import transport from "../../../vendor/meta-mesh/packages/mesh-transport/transport-wasm/meta_mesh_bg.wasm";

export async function dialWorkspacePeer(route: { endpoint: string; relayUrl: string }, seed: Uint8Array) {
  initSync({ module: transport });
  const node = await BrowserNode.start(seed.slice(), [route.relayUrl]);
  const dial = async () => {
    const connection = meshNetworkConnection(await node.dialRelay(route.endpoint, route.relayUrl), new WasmIngressBudgetProfile());
    if (connection.remoteEndpointId !== route.endpoint) throw new Error("Mesh route resolved to another endpoint");
    return connection;
  };
  try {
    return { connection: await dial(), dial, endpoint: node.endpointId, close: () => node.close("Participant sync complete") };
  } catch (error) {
    await node.close("Participant connection failed").catch(() => {});
    throw error;
  }
}

type AutomationPeer = {
  workspaceId: string;
  peer: WorkspaceMemberBundle;
  relayUrl: string;
  authority: WorkspaceWriteAuthorityEvidence;
  profile: LocalProfile;
  grant: AutomationMembershipGrant;
  archiveAuthority?: unknown;
};

async function dialAutomationPeer(input: AutomationPeer, endpoint: string) {
  const domain = new TextEncoder().encode(`META-MESH/1 participant transport endpoint\0${input.workspaceId}`);
  const derivation = new Uint8Array(await crypto.subtle.sign("Ed25519", input.profile.privateKeys.devicePrivateKey, domain));
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", derivation));
  derivation.fill(0);
  return dialWorkspacePeer({ endpoint, relayUrl: input.relayUrl }, seed).finally(() => seed.fill(0));
}

export async function withAutomationMeshPeer<T>(
  input: AutomationPeer,
  store: AutomationMeshStore,
  action: (peer: { authority: WorkspaceWriteAuthorityEvidence;
    publish(): Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  initPolicy({ module: policy });
  await initializePolicyBrowserRuntime();
  const { workspaceId, profile, grant, authority, peer } = input;
  store.ensureCurrent();
  const route = peer.advertisement.payload;
  const link = await dialAutomationPeer(input, route.endpoint);
  try {
    const own = await createPeerAdvertisement(profile, workspaceId, link.endpoint, { grant, instanceId: "reaction",
      ownerPublicKey: authority.currentOwner.publicKey, ownerCertificates: authority.currentOwner.certificates });
    const capabilities = workspacePeerCapabilities;
    const { currentOwner, currentEpoch: _currentEpoch, ...controls } = authority;
    const snapshot = { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document: [] };
    const runtime = new BrowserWorkspaceRuntime({
      workspace: workspaceId, config: { localDevice: profile.device.deviceId, localPerson: profile.identity.personId,
        localAccessEpoch: grant.payload.accessEpoch, archiveAuthority: input.archiveAuthority },
      initialSnapshot: { empty: snapshot }, policy: { evaluateWorkspace }, storage: store.checkpoint,
      blobs: new MeshBlobStore(new MemoryMeshStore()),
      handshake: () => ({ workspaceId, peer: own, capabilities }),
      onPeerAck: store.onPeerAck,
      receivePeerPayload: store.mergeChat ? async (_peer, payload, ensureCurrent) => {
        if (!payload || typeof payload !== "object" || !("kind" in payload) || payload.kind !== "chat" || !("value" in payload)) {
          throw new Error("Unsupported automation payload");
        }
        await ensureCurrent();
        await store.mergeChat!(payload.value);
      } : undefined,
      connect: async endpoint => {
        store.ensureCurrent();
        if (endpoint !== route.endpoint) throw new Error("Automation peer route changed");
        return link.connection;
      },
    });
    if (await store.checkpoint.read() && canonicalizeJson(await runtime.admittedAuthority()) !== canonicalizeJson(authority)) {
      await runtime.dispatch({ type: "authority", snapshot });
    }
    await runtime.dispatch({ type: "peerRoute", endpoint: route.endpoint, handshake: { workspaceId, peer, capabilities } });
    await runtime.pullPeer(route.endpoint);
    const current = await runtime.editableEvidence();
    const lineage = await runtime.historyLineage();
    const latest = lineage.at(-1);
    if (store.baselineId && !lineage.some(baseline => ownerHistorySnapshotRouting({ signedJson: baseline.signed }).baselineId === store.baselineId)) {
      throw new Error("Automation archive lineage is unavailable");
    }
    const history = latest && { signedJson: latest.signed, document: latest.document,
      proofs: Object.entries(latest.objects).map(([objectId, bytes]) => ({ objectId, bytes })) };
    await store.applyProjection(current.document, current.proofs, authority, history);
    await runtime.pullPeerPayload(route.endpoint);
    return await action({ authority, async publish() {
      store.ensureCurrent();
      await runtime.flushPeer(route.endpoint);
      const chat = await store.readChat?.();
      if (chat != null) await runtime.sendPeerPayload(route.endpoint, { kind: "chat", value: chat });
      store.ensureCurrent();
    } });
  } finally {
    await link.close().catch(() => {});
  }
}

export async function syncAutomationMesh<T>(
  input: Omit<AutomationPeer, "relayUrl" | "peer"> & { connection: AutomationMeshConnection },
  store: AutomationMeshStore, action: Parameters<typeof withAutomationMeshPeer<T>>[2],
): Promise<T> {
  let failure: unknown;
  let admitted = false;
  for (const route of input.connection.routes) {
    try {
      return await withAutomationMeshPeer({ ...input, ...route }, store, peer => {
        admitted = true;
        return action(peer);
      });
    } catch (error) {
      if (admitted) throw error;
      failure = error;
    }
  }
  throw failure ?? new Error("No workspace peer is available");
}
