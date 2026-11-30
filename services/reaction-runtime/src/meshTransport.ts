import { meshNetworkConnection } from "@meta-uber/mesh-transport";
import { BrowserNode, WasmIngressBudgetProfile, initSync } from "@meta-uber/mesh-transport/transport-wasm";
import { WasmMeshAuthenticatedSessions, WasmStateCore, initSync as initPolicy } from "@meta-uber/mesh-transport/wasm";
import { BrowserMeshOutgoingHandshake, MeshHandshakeCodec } from "@meta-uber/mesh-runtime";
import { createPeerAdvertisement, verifyWorkspaceMemberBundle, type AutomationMembershipGrant,
  type WorkspaceMemberBundle, type WorkspaceRevocation } from "@meta-uber/mesh-workspace";
import type { LocalProfile } from "../../../src/domain/identity";
import { sha256Base64Url } from "../../../src/domain/identityCrypto";
import type { AutomationMeshConnection } from "../../../src/domain/automationMeshConnection";
import type { WorkspaceWriteAuthorityEvidence } from "../../../src/product-replica";
import { initializePolicyBrowserRuntime, assertRequiredMeshCapabilities, CAUSAL_WRITE_ADMISSION_CAPABILITY } from "../../../src/iroh";
import { liveAutomergeWorkspaceSync, publishConfirmedWorkspace, workspaceSet, type WorkspaceSetStore } from "../../../src/sync/workspaceSet";
import * as Automerge from "@automerge/automerge/slim";
import policy from "../../../vendor/meta-mesh/packages/mesh-transport/wasm/policy/meta_mesh_policy_bg.wasm";
import transport from "../../../vendor/meta-mesh/packages/mesh-transport/transport-wasm/meta_mesh_bg.wasm";

export async function dialWorkspacePeer(route: { endpoint: string; relayUrl: string }, seed: Uint8Array) {
  initSync({ module: transport });
  const node = await BrowserNode.start(seed.slice(), [route.relayUrl]);
  try {
    const connection = meshNetworkConnection(await node.dialRelay(route.endpoint, route.relayUrl), new WasmIngressBudgetProfile());
    if (connection.remoteEndpointId !== route.endpoint) throw new Error("Mesh route resolved to another endpoint");
    return { connection, endpoint: node.endpointId, close: () => node.close("Participant sync complete") };
  } catch (error) {
    await node.close("Participant connection failed").catch(() => {});
    throw error;
  }
}

export async function openAutomationMeshPeer(input: {
  workspaceId: string;
  secret: string;
  peer: WorkspaceMemberBundle;
  relayUrl: string;
  authority: WorkspaceWriteAuthorityEvidence;
  document: Uint8Array;
  profile: LocalProfile;
  grant: AutomationMembershipGrant;
}) {
  initPolicy({ module: policy });
  await initializePolicyBrowserRuntime();
  const { workspaceId, secret, peer, relayUrl, authority, document, profile, grant } = input;
  const verify = (bundle: WorkspaceMemberBundle, evidence: WorkspaceWriteAuthorityEvidence, allowStaleRoute = false) =>
    verifyWorkspaceMemberBundle(bundle, { workspaceId, ownerPersonId: evidence.currentOwner.personId,
      ownerPublicKey: evidence.currentOwner.publicKey, ownerCertificates: evidence.currentOwner.certificates,
      ownerHistory: [evidence.genesisOwner], allowStaleRoute });
  const route = (await verify(peer, authority, true)).advertisement.payload;
  // The participant can reconnect without creating a new device route for every command.
  const domain = new TextEncoder().encode(`META-MESH/1 participant transport endpoint\0${workspaceId}`);
  const derivation = new Uint8Array(await crypto.subtle.sign("Ed25519", profile.privateKeys.devicePrivateKey, domain));
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", derivation));
  derivation.fill(0);
  const link = await dialWorkspacePeer({ endpoint: route.endpoint, relayUrl }, seed).finally(() => seed.fill(0));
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
    return { ...link, authority: result.credential, remoteDeviceId: result.remote.deviceId };
  } catch (error) {
    await link.close().catch(() => {});
    throw error;
  } finally { sessions.free(); }
}

export async function withAutomationMeshPeer<T>(
  input: Parameters<typeof openAutomationMeshPeer>[0],
  store: WorkspaceSetStore,
  action: (peer: { authority: WorkspaceWriteAuthorityEvidence;
    publish(): Promise<{ kind: "mesh-workspace-delivery"; peerDeviceId: string; snapshotHash: string }>;
  }) => Promise<T>,
): Promise<T> {
  const { workspaceId, secret, profile } = input;
  const peer = await openAutomationMeshPeer(input);
  const frontier = Promise.withResolvers<void>();
  void frontier.promise.catch(() => {});
  const live = liveAutomergeWorkspaceSync(peer.connection, secret, {
    ...store,
    async observePeerFrontier(id, deviceId, heads, ensureCurrent) {
      await store.observePeerFrontier?.(id, deviceId, heads, ensureCurrent);
      await ensureCurrent();
      const retained = Automerge.load(await store.read(id));
      try { if (Automerge.hasHeads(retained, [...heads])) frontier.resolve(); }
      finally { Automerge.free(retained); }
    },
  }, workspaceId, profile.device.deviceId, peer.remoteDeviceId, error => {
    if (error) frontier.reject(error);
  });
  const disconnected = live.done.then(() => { throw new Error("The workspace peer disconnected"); });
  void disconnected.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The workspace peer has not confirmed its current frontier")), 12_000);
    });
    await Promise.race([live.reconcile().then(() => frontier.promise), disconnected, deadline]);
    clearTimeout(timer);
    return await action({ authority: peer.authority, async publish() {
      const replica = workspaceSet(store, [workspaceId]);
      try {
        const bytes = await replica.snapshot();
        await publishConfirmedWorkspace(peer.connection, secret, bytes);
        return { kind: "mesh-workspace-delivery", peerDeviceId: peer.remoteDeviceId, snapshotHash: await sha256Base64Url(bytes) };
      }
      finally { replica.closeProofSources(); }
    } });
  } finally {
    clearTimeout(timer);
    await live.close().catch(() => {});
    await peer.close().catch(() => {});
    // Closing disconnects first. Wait for already accepted replica updates before authoring the next command.
    await live.done.catch(() => {});
  }
}

export async function syncAutomationMesh<T>(
  input: Omit<Parameters<typeof openAutomationMeshPeer>[0], "secret" | "relayUrl" | "peer"> & { connection: AutomationMeshConnection },
  store: WorkspaceSetStore, action: Parameters<typeof withAutomationMeshPeer<T>>[2],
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
