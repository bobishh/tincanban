import type * as PrivateReplicaRepositoryModule from "./rusty/privateReplicaRepository"
import { beforeEach, expect, test, vi } from "vitest"
import type { WorkspaceAuthorityRecord } from "./peer/peerStore"
import type * as PeerStoreModule from "./peer/peerStore"
import type { VerifiedOwnerReconnectWorkspace } from "@meta-uber/mesh-workspace"
import { createPeerAdvertisement, createWorkspaceGrant } from "@meta-uber/mesh-workspace"
import { BrowserIdentityStore } from "@meta-uber/mesh-identity"
import type { WorkspaceSyncStore } from "./peer/workspaceSyncStore"
import { bootstrapIdentity, resetIdentityStorageForTest, signEnvelope } from "../domain/identity"
import { persistVerifiedOwnerReconnect } from "./ownerReconnectFlow"

const state = vi.hoisted(() => ({ authority: null as WorkspaceAuthorityRecord | null,
  sync: vi.fn(), order: [] as string[] }))
vi.mock("./peer/peerStore", async importOriginal => ({ ...await importOriginal<typeof PeerStoreModule>(), peerStore: {
  getWorkspaceAuthority: async () => state.authority,
} }))
vi.mock("../runtime/workspaceInvitation", () => ({ syncApprovedWorkspaces: state.sync }))
vi.mock("./rusty/privateReplicaRepository", async importOriginal => ({
  ...await importOriginal<typeof PrivateReplicaRepositoryModule>(),
  getReplicaConfigurations: async () => [], setReplicaPreference: async () => { state.order.push("config") },
}))
vi.mock("./rusty/replicaCredentialFreeze", () => ({ assertReplicaCredentialsUnfrozen: async () => {} }))

beforeEach(() => {
  resetIdentityStorageForTest()
  state.authority = null
  state.order = []
  state.sync.mockReset().mockImplementation(async ({ guard }) => { await guard(); state.order.push("receive") })
})

async function fixture() {
  const profile = await bootstrapIdentity("Current owner")
  const workspaceId = "offline-owner-copy"
  const owner = { personId: profile.identity.personId, publicKey: profile.identity.publicKey, certificates: [profile.certificate] }
  const scopeAuthoritySnapshot = { genesis: await signEnvelope(profile.privateKeys.devicePrivateKey, {
    kind: "scope-genesis", version: 1, scopeId: workspaceId, creator: owner, controlEpoch: 1,
  }, profile.device.deviceId), grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const token = Buffer.alloc(32, 4).toString("base64url")
  const source = await new BrowserIdentityStore({ storageKey: crypto.randomUUID() }).bootstrap("Participant")
  const grant = await createWorkspaceGrant(profile, workspaceId, source.identity.personId, "editor")
  const sourcePeer = await createPeerAdvertisement(source, workspaceId, "source-endpoint", {
    instanceId: "source-instance", grant, ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates,
  })
  const persistent = await createPeerAdvertisement(source, workspaceId, "persistent-endpoint", {
    instanceId: "persistent-instance", grant, ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates,
  })
  const verified: VerifiedOwnerReconnectWorkspace = { workspaceId, offerDigest: "verified-offer", title: "Board",
    sourcePersonId: source.identity.personId, sourceDeviceId: source.device.deviceId, sourceEndpointId: "source-endpoint",
    sourceRole: "editor", sourcePeer, grant,
    workspaceAuthority: { genesisOwner: owner, currentOwner: owner, genesisEpoch: 1, currentEpoch: 1,
      ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] },
    scopeAuthoritySnapshot, ownerStorageProof: {
      authorization: await signEnvelope(profile.privateKeys.devicePrivateKey, {
        kind: "workspace-rusty-access" as const, version: 2 as const,
      }, profile.device.deviceId),
      certificates: [profile.certificate],
    }, meshEnvelope: { version: 1, workspaceId, ownerPersonId: owner.personId,
      ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates, transportSecret: token, epoch: 1,
      peers: [persistent], scopeAuthoritySnapshot }, replicaConfig: { purpose: "workspace", origin: "https://rusty.example", workspaceId,
      scopeId: token, servicePublicKey: token, readToken: token, writeToken: token, keyEpoch: 1,
      contentKey: token, policyRevision: 1 },
  }
  const control = { failActivation: true, ownerChanged: false }
  const store: WorkspaceSyncStore = { hasWorkspace: async () => false,
    recordVerifiedOwnerWorkspace: async () => { state.order.push("catalog") },
    activate: async () => {
      state.order.push("activate")
      if (control.failActivation) throw new Error("Activation interrupted")
    } }
  const mesh = {
    prepareInvitation: async () => ({
      entries: [],
      install: async () => {
        state.authority = { version: 1, workspaceId, epoch: 1, ownerPublicKey: owner.publicKey,
          ownerPersonId: control.ownerChanged ? "another-owner" : owner.personId,
          ownerCertificates: owner.certificates, scopeAuthoritySnapshot, catalog: {}, updatedAt: new Date().toISOString() }
        state.order.push("mesh-install")
      },
    }),
    createGuestAdvertisements: vi.fn(async () => []),
  }
  const connection = { remoteEndpointId: "source-endpoint", openStream: vi.fn(), acceptStream: vi.fn(), close: vi.fn() }
  const input = { mesh, invitationId: "owner-copy-retry", profile, workspaceId, verified, store,
    transport: { connection, localEndpointId: "owner-endpoint", signal: new AbortController().signal }, ensureCurrent: async () => {} }
  return { input, control }
}

test("Given only a participant copy and a verified owner reconnect, when activation fails and retries, then persist owner authority before publishing and acknowledge only the successful activation", async () => {
  const { input, control } = await fixture()
  await expect(persistVerifiedOwnerReconnect(input)).rejects.toThrow("Activation interrupted")
  expect(state.order).toEqual(["mesh-install", "receive", "catalog", "config", "activate"])
  control.failActivation = false
  await expect(persistVerifiedOwnerReconnect(input)).resolves.toBeUndefined()
  const afterSuccess = [...state.order]
  await expect(persistVerifiedOwnerReconnect(input)).resolves.toBeUndefined()
  expect(state.order).toEqual(afterSuccess)
})

test("Given a newer owner is retained by the durable authority merge, when reconnect commits, then stop before publishing the old owner's catalog or configuration", async () => {
  const { input, control } = await fixture()
  control.ownerChanged = true
  await expect(persistVerifiedOwnerReconnect(input)).rejects.toThrow("The board owner changed during reconnect")
  expect(state.order).toEqual(["mesh-install"])
})

test("Given a verified board copy without Rusty, when its current owner reconnects, then preserve authority and activate without creating storage configuration", async () => {
  const { input, control } = await fixture()
  control.failActivation = false
  delete (input.verified as Partial<VerifiedOwnerReconnectWorkspace>).replicaConfig
  await expect(persistVerifiedOwnerReconnect(input)).resolves.toBeUndefined()
  expect(state.order).toEqual(["mesh-install", "receive", "catalog", "activate"])
})

test("Given a mesh envelope rejected by invitation admission, when an owner reconnect commits, then leave board and catalog untouched", async () => {
  const { input } = await fixture()
  input.mesh.prepareInvitation = async () => { throw new Error("Mesh owner mismatch") }
  await expect(persistVerifiedOwnerReconnect(input)).rejects.toThrow("Mesh owner mismatch")
  expect(state.order).toEqual([])
})

test("Given a reconnect containing Rusty settings without verified owner proof, when it commits, then reject before publishing anything", async () => {
  const { input } = await fixture()
  delete input.verified.ownerStorageProof
  await expect(persistVerifiedOwnerReconnect(input)).rejects.toThrow(/proof/i)
  expect(state.order).toEqual([])
})

test("Given a temporary pairing connection, when receiving the owner's board, then admit the participant's signed persistent route for later edits", async () => {
  const { input, control } = await fixture()
  control.failActivation = false
  await persistVerifiedOwnerReconnect(input)
  expect(state.sync).toHaveBeenCalledWith(expect.objectContaining({
    envelopes: [expect.objectContaining({ peers: expect.arrayContaining([input.verified.sourcePeer, ...input.verified.meshEnvelope.peers]) })],
  }))
})
