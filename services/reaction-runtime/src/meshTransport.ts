import { meshNetworkConnection } from "@meta-uber/mesh-transport";
import { BrowserNode, WasmIngressBudgetProfile, initSync } from "@meta-uber/mesh-transport/transport-wasm";
import { BrowserMeshOutgoingHandshake, MeshHandshakeCodec } from "@meta-uber/mesh-runtime";
import { BrowserWorkspaceRuntime, createPeerAdvertisement, verifyWorkspaceMemberBundle, type AutomationMembershipGrant,
  type WorkspaceMemberBundle, type WorkspaceRevocation } from "@meta-uber/mesh-workspace";
import type { LocalProfile } from "../../../src/domain/identity";
import { sha256Base64Url } from "../../../src/domain/identityCrypto";
import type { AutomationMeshConnection } from "../../../src/domain/automationMeshConnection";
import type { WorkspaceWriteAuthorityEvidence } from "../../../src/product-replica";
import type { AutomationMeshStore } from "../../../workers/automation/src/replica";
import { automationWorkspaceAuthority, queueAutomationChanges, readAutomationWorkspace } from "../../../workers/automation/src/automationWorkspaceJournal";
import { initializePolicyBrowserRuntime, assertRequiredMeshCapabilities, CAUSAL_WRITE_ADMISSION_CAPABILITY } from "../../../src/iroh";
import { liveWorkspaceControl, publishConfirmedWorkspace } from "../../../src/sync/workspaceSet";
import { evaluateWorkspace, initSync as initPolicy, WasmMeshAuthenticatedSessions,
  WasmStateCore } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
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

async function openAutomationControlPeer(input: AutomationPeer & { secret: string; document: Uint8Array }) {
  const { workspaceId, secret, peer, authority, document, profile, grant } = input;
  const verify = (bundle: WorkspaceMemberBundle, evidence: WorkspaceWriteAuthorityEvidence, allowStaleRoute = false) =>
    verifyWorkspaceMemberBundle(bundle, { workspaceId, ownerPersonId: evidence.currentOwner.personId,
      ownerPublicKey: evidence.currentOwner.publicKey, ownerCertificates: evidence.currentOwner.certificates,
      ownerHistory: [evidence.genesisOwner], allowStaleRoute });
  const route = (await verify(peer, authority, true)).advertisement.payload;
  const link = await dialAutomationPeer(input, route.endpoint);
  const sessions = new WasmMeshAuthenticatedSessions();
  try {
    const codec = new MeshHandshakeCodec();
    const own = await createPeerAdvertisement(profile, workspaceId, link.endpoint, { grant,
      ownerPublicKey: authority.currentOwner.publicKey, ownerCertificates: authority.currentOwner.certificates,
      instanceId: "reaction" });
    const handshake = new BrowserMeshOutgoingHandshake({
      secret: () => secret,
      workspaceId: () => workspaceId,
      request: async (evidence: WorkspaceWriteAuthorityEvidence) => ({
        workspaceId, peer: own, ownershipTransfers: evidence.ownershipTransfers, successionClaims: evidence.successionClaims,
        successionVotes: [], revocations: evidence.revocations as WorkspaceRevocation[],
        deviceRevocations: evidence.deviceRevocations.map(({ record, signer }) => ({ record, authority: signer })) as
          Parameters<MeshHandshakeCodec["encodeRequest"]>[1]["deviceRevocations"],
        departures: evidence.departures as Parameters<MeshHandshakeCodec["encodeRequest"]>[1]["departures"],
        capabilities: [...codec.capabilities(), CAUSAL_WRITE_ADMISSION_CAPABILITY],
      }),
      mergeAuthority: async (known, response) => {
        assertRequiredMeshCapabilities(response.capabilities);
        const incoming = { ...known, ownershipTransfers: response.ownershipTransfers, successionClaims: response.successionClaims,
          revocations: response.revocations, deviceRevocations: (response.deviceRevocations ?? []).map(({ record, authority: signer }) => ({ record, signer })),
          departures: response.departures ?? [] };
        const merged: WorkspaceWriteAuthorityEvidence = WasmStateCore.prepareWriteEvidence({
          incoming, known, records: [], genesisPersonId: known.genesisOwner.personId, remoteOwnerPersonId: known.genesisOwner.personId,
        });
        return merged;
      },
      verifyPeer: async (known, bundle) => {
        const { advertisement: { payload } } = await verify(bundle, known);
        return { deviceId: payload.deviceId, personId: payload.personId, endpoint: payload.endpoint };
      },
      admit: async (known, response, endpoint) => {
        const snapshot = { workspaceId, genesisOwner: known.genesisOwner, genesisEpoch: known.genesisEpoch,
          expectedCurrentOwner: known.currentOwner, document: Array.from(document), ownershipTransfers: known.ownershipTransfers,
          successionClaims: known.successionClaims, revocations: known.revocations, deviceRevocations: known.deviceRevocations,
          departures: known.departures };
        const identity = { personId: profile.identity.personId, publicKey: profile.identity.publicKey, certificates: [profile.certificate] };
        if (WasmStateCore.decideWorkspaceAccess({ snapshot, identity, deviceId: profile.device.deviceId,
          grant, departures: known.departures, legacyAuthorityEvidence: [] }, Date.now()) !== "automation") {
          throw new Error("Mesh automation access was revoked");
        }
        return sessions.admit(response, snapshot, endpoint, Date.now());
      },
      putVerifiedBundle: async () => {},
      trace: () => {},
    }, codec);
    const result = await handshake.exchange(link.connection, authority, crypto.randomUUID(), route.deviceId);
    return { ...link, authority: result.credential, peer: result.response.peer };
  } catch (error) {
    await link.close().catch(() => {});
    throw error;
  } finally { sessions.free(); }
}

export async function withAutomationMeshPeer<T>(
  input: AutomationPeer & { secret?: string },
  store: AutomationMeshStore,
  action: (peer: { authority: WorkspaceWriteAuthorityEvidence;
    publish(): Promise<{ kind: "mesh-workspace-delivery"; peerDeviceId: string; snapshotHash: string }>;
  }) => Promise<T>,
): Promise<T> {
  initPolicy({ module: policy });
  await initializePolicyBrowserRuntime();
  const { workspaceId, secret, profile, grant } = input;
  store.ensureCurrent();
  const control = secret ? await openAutomationControlPeer({ ...input, secret, document: await store.read() }) : undefined;
  const authority = control?.authority ?? input.authority;
  const peer = control?.peer ?? input.peer;
  const route = peer.advertisement.payload;
  const link = control ?? await dialAutomationPeer(input, route.endpoint);
  let live: ReturnType<typeof liveWorkspaceControl> | undefined;
  try {
    const receivedChat: unknown[] = [];
    if (control && secret && store.mergeChat) {
      live = liveWorkspaceControl(control.connection, secret, {
        read: () => store.read(),
        merge: async () => { throw new Error("Workspace document batches use the shared journal"); },
        mergeChat: async (_id, batch) => {
          if (receivedChat.length >= 16) throw new Error("Workspace chat receive queue is full");
          receivedChat.push(batch);
        },
        activate: async () => {},
      }, workspaceId, profile.device.deviceId, route.deviceId, undefined, {
        ensureCurrent: () => store.ensureCurrent(),
      });
      void live.done.catch(() => {});
    }
    const data = control ? await link.dial() : link.connection;
    const own = await createPeerAdvertisement(profile, workspaceId, link.endpoint, { grant, instanceId: "reaction",
      ownerPublicKey: authority.currentOwner.publicKey, ownerCertificates: authority.currentOwner.certificates });
    const capabilities = ["iroh-gossip-v1", "automerge-sync-v1", "device-revocation-v1"];
    const snapshot = automationWorkspaceAuthority(workspaceId, authority);
    const runtime = new BrowserWorkspaceRuntime({
      workspace: workspaceId, config: { localDevice: profile.device.deviceId, localPerson: profile.identity.personId,
        localAccessEpoch: grant.payload.accessEpoch, archiveAuthority: input.archiveAuthority },
      initialSnapshot: { empty: snapshot }, policy: { evaluateWorkspace }, storage: store.checkpoint,
      blobs: { readRange: async () => undefined, putStream: async () => { throw new Error("Automation cannot store workspace attachments"); } },
      handshake: () => ({ workspaceId, peer: own, capabilities }),
      connect: async endpoint => {
        store.ensureCurrent();
        if (endpoint !== route.endpoint) throw new Error("Automation peer route changed");
        return data;
      },
    });
    if (await store.checkpoint.read()) {
      await runtime.dispatch({ type: "authority", snapshot });
      if (await runtime.projection()) await queueAutomationChanges(runtime, profile, await store.read(), await store.readProofs());
    }
    await runtime.dispatch({ type: "peerRoute", endpoint: route.endpoint, handshake: { workspaceId, peer, capabilities } });
    await runtime.pullPeer(route.endpoint);
    const current = await readAutomationWorkspace(runtime, await store.read(), store.baselineId);
    await store.applyProjection(current.document, current.proofs, authority, current.history);
    for (const chat of receivedChat.splice(0)) await store.mergeChat?.(chat);
    return await action({ authority, async publish() {
      store.ensureCurrent();
      await queueAutomationChanges(runtime, profile, await store.read(), await store.readProofs());
      await runtime.flushPeer(route.endpoint);
      const document = await runtime.editableDocument();
      const chat = await store.readChat?.();
      if (chat != null) {
        if (!control || !secret) throw new Error("Workspace chat route is unavailable");
        const batch = WasmStateCore.encodeWorkspaceSet([{ id: workspaceId, bytes: "", chat }]);
        await publishConfirmedWorkspace(control.connection, secret, batch);
      }
      store.ensureCurrent();
      return { kind: "mesh-workspace-delivery", peerDeviceId: route.deviceId, snapshotHash: await sha256Base64Url(document) };
    } });
  } finally {
    await live?.close().catch(() => {});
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
      return await withAutomationMeshPeer({ ...input, ...route, secret: input.connection.secret }, store, peer => {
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
