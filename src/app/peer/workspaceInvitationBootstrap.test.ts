import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { openWorkspaceJournal, readWorkspaceEngineCheckpoint, transactionDone } from "../../storageJournal"
import { defaultStorage } from "../../storage"
import { peerStore } from "./peerStore"
const evalSpy = vi.hoisted(() => vi.fn())
vi.mock("../../runtime/workspaceEngineWorkerClient", () => ({ evaluateWorkspaceInWorker: evalSpy }))
vi.mock("../../runtime/workspaceEngineJournal", () => ({ refreshWorkspaceEngineAuthority: vi.fn(async () => undefined) }))
beforeEach(() => {
  resetIdentityStorageForTest()
  vi.stubGlobal("navigator", { userAgent: "test", locks: { request: (_name: string, op: () => Promise<unknown>) => op() } })
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  evalSpy.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

it("Given verified invitation authority and no local checkpoint, when opening for restore, then initialize the engine from that authority without reading the peer catalog", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const profile = await bootstrapIdentity("Invitation owner")
  const workspace = crypto.randomUUID()
  const authority = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret",
    epoch: 1, updatedAt: new Date().toISOString(), catalog: {} }
  const plan = await planInvitationAuthority({ envelope: { ...authority, peers: [] }, localPersonId: profile.identity.personId,
    localDeviceId: profile.device.deviceId, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
  const envelope = { ...authority, peers: [peer] }
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "invited-checkpoint", reviewPending: false, effects: [] }))
  const read = vi.spyOn(peerStore, "getWorkspaceCredential")
  try {
    const open = () => openInvitationReplica({ envelope, profile, peer, restore: true, invitationAuthority: plan,
      invitationRevision: null, assertActive() {}, connect: async () => { throw new Error("unused") } })
    const runtime = await open()
    expect(runtime).toBeDefined()
    expect(read).not.toHaveBeenCalled()
    expect(await readWorkspaceEngineCheckpoint(workspace)).toMatchObject({ bytes: "invited-checkpoint" })
    const revision = await defaultStorage.readWorkspaceRevision(workspace)
    await open()
    expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(revision)
    expect(evalSpy).toHaveBeenCalledOnce()
  } finally { read.mockRestore() }
})

it("Given invitation preflight, when a different revision appears before bootstrap, then reject without replacing it", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const profile = await bootstrapIdentity("Invitation owner"), workspace = crypto.randomUUID()
  const authority = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret",
    epoch: 1, updatedAt: new Date().toISOString(), catalog: {} }
  const plan = await planInvitationAuthority({ envelope: { ...authority, peers: [] }, localPersonId: profile.identity.personId,
    localDeviceId: profile.device.deviceId, previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
  const db = await openWorkspaceJournal(), tx = db.transaction("revisions", "readwrite"), done = transactionDone(tx)
  tx.objectStore("revisions").put({ id: workspace, workspaceId: workspace, revision: "newer" })
  await done
  await expect(openInvitationReplica({ envelope: { ...authority, peers: [peer] }, profile, peer, restore: true,
    invitationAuthority: plan, invitationRevision: null, assertActive() {} })).rejects.toThrow(/changed/i)
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe("newer")
})

it("Given an SDK-verified owner invitation, when bootstrapping with the real WorkspaceEngine, then retain a restorable checkpoint", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { evaluateWorkspace } = await import("../../vendor/browser-policy/tincanban_browser_policy.js")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const profile = await bootstrapIdentity("Owner"), workspace = crypto.randomUUID()
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret",
    epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: profile.identity.personId, localDeviceId: profile.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
  evalSpy.mockImplementation(async (config, snapshot, checkpoint, request, now) => evaluateWorkspace(config, snapshot, checkpoint, request, now))
  await openInvitationReplica({ envelope: { ...envelope, peers: [peer] }, profile, peer, restore: true,
    invitationAuthority: plan, invitationRevision: null, assertActive() {} })
  const saved = await readWorkspaceEngineCheckpoint(workspace)
  expect(saved?.bytes).toBeTruthy()
  const reopened = JSON.parse(evaluateWorkspace(saved!.configuration, "null", saved!.bytes, '{"type":"inspect","metadataOnly":true}', Date.now()))
  expect(reopened.rejection).toBeFalsy()
})

it("Given an invitation planned for one identity, when a different identity attempts bootstrap, then leave storage unchanged", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const owner = await bootstrapIdentity("Owner"), workspace = crypto.randomUUID()
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: owner.identity.personId, localDeviceId: owner.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", certificates: [owner.certificate] })
  resetIdentityStorageForTest()
  const other = await bootstrapIdentity("Other")
  await expect(openInvitationReplica({ envelope: { ...envelope, peers: [peer] }, profile: other, peer, restore: true,
    invitationAuthority: plan, invitationRevision: null, assertActive() {} })).rejects.toThrow(/identity/i)
  expect(await readWorkspaceEngineCheckpoint(workspace)).toBeUndefined()
})

it("Given the same invitation is accepted concurrently, when both initialize, then reuse one durable checkpoint", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const profile = await bootstrapIdentity("Owner"), workspace = crypto.randomUUID()
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: profile.identity.personId, localDeviceId: profile.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "invited-checkpoint", reviewPending: false, effects: [] }))
  const open = () => openInvitationReplica({ envelope: { ...envelope, peers: [peer] }, profile, peer, restore: true,
    invitationAuthority: plan, invitationRevision: null, assertActive() {} })
  await expect(Promise.all([open(), open()])).resolves.toHaveLength(2)
  expect(await readWorkspaceEngineCheckpoint(workspace)).toMatchObject({ bytes: "invited-checkpoint" })
})

it("Given an approved guest invitation, when the application installs and retries it, then persist one SDK checkpoint and its authority projection", async () => {
  const { createPeerAdvertisement, createWorkspaceGrant } = await import("@meta-uber/mesh-workspace")
  const { evaluateWorkspace } = await import("../../vendor/browser-policy/tincanban_browser_policy.js")
  const { createInvitationCommitPort } = await import("../../runtime/workspaceInvitation")
  const { prepareWorkspaceInvitation } = await import("./workspaceInvitationInstall")
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest"), workspace = crypto.randomUUID()
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor")
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", certificates: [owner.certificate] })
  const guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", certificates: [guest.certificate] })
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [ownerPeer] }
  evalSpy.mockImplementation(async (config, snapshot, checkpoint, request, now) => evaluateWorkspace(config, snapshot, checkpoint, request, now))
  const port = createInvitationCommitPort({ profile: guest, envelopes: [envelope], advertisements: [guestPeer], assertActive() {} })
  const prepared = await prepareWorkspaceInvitation({ envelopes: [envelope], workspaceIds: [workspace], grants: [grant],
    profile: guest, port, now: Date.now(), assertActive() {} })
  await prepared.install()
  const revision = await defaultStorage.readWorkspaceRevision(workspace)
  expect((await peerStore.getWorkspaceCredential(workspace))?.localGrant).toEqual(grant)
  const { localWorkspaceAdmissionAuthority } = await import("../../runtime/changeAuthorization")
  expect((await readWorkspaceEngineCheckpoint(workspace))?.authorityFingerprint).toBe(
    (await localWorkspaceAdmissionAuthority({ id: workspace, ownerPersonId: owner.identity.personId })).fingerprint)
  await prepared.install()
  // An Identity route backup includes empty optional catalog collections.
  const next = { ...envelope, ownerHistory: [], revocations: [], deviceRevocations: [], departures: [] }
  const restored = await prepareWorkspaceInvitation({ envelopes: [next], workspaceIds: [workspace], grants: [grant],
    profile: guest, port, now: Date.now(), assertActive() {} })
  await restored.install()
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(revision)
})

it.each(["progress", "heads", "device", "review", "authority"])(
  "Given approved owner enrollment, when %s changes before install, then allow only transport progress and retain the latest checkpoint", async change => {
    const { createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
    const { createInvitationCommitPort } = await import("../../runtime/workspaceInvitation")
    const { prepareWorkspaceInvitation } = await import("./workspaceInvitationInstall")
    const { persistRuntimeCheckpoint } = await import("../../runtime/workspaceCommit")
    const profile = await bootstrapIdentity("Owner"), workspace = crypto.randomUUID()
    const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
    const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
      ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret", epoch: 1, peers: [peer] }
    const port = createInvitationCommitPort({ profile, envelopes: [envelope], advertisements: [peer], assertActive() {} })
    const prepare = () => prepareWorkspaceInvitation({ envelopes: [envelope], workspaceIds: [workspace], grants: [], profile,
      port, now: Date.now(), assertActive() {} })
    evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "initial", reviewPending: false, effects: [] }))
    await (await prepare()).install()
    const db = await openWorkspaceJournal()
    const configuration = (await readWorkspaceEngineCheckpoint(workspace))!.configuration
    const advance = async (bytes: string, next: boolean) => persistRuntimeCheckpoint(db, workspace,
      (await defaultStorage.readWorkspaceRevision(workspace))!, {
        kind: "advance", bytes, checkWrite() {}, reviewPending: next && change === "review",
        configuration: next && change === "device" ? JSON.stringify({ ...JSON.parse(configuration), localDevice: "other" }) : configuration,
        authorityFingerprint: next && change === "authority" ? "revoked" : undefined,
        projection: { bytes: Uint8Array.of(7), heads: [next && change === "heads" ? "new" : "saved"],
          state: { id: workspace, title: "Board", ownerPersonId: profile.identity.personId } },
      }, () => {})
    await advance("admitted", false)
    const pending = await prepare()
    await advance("latest", true)
    if (change === "progress") await pending.install()
    else await expect(pending.install()).rejects.toThrow(/authority changed/i)
    expect((await readWorkspaceEngineCheckpoint(workspace))?.bytes).toBe("latest")
  })

it("Given an admitted owner and signed guest route, when recording the invitation and retrying, then the real SDK checkpoint retains one grant", async () => {
  const { planInvitationAuthority, createPeerAdvertisement, createWorkspaceGrant, workspacePeerCapabilities } = await import("@meta-uber/mesh-workspace")
  const { evaluateWorkspace } = await import("../../vendor/browser-policy/tincanban_browser_policy.js")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Guest"), workspace = crypto.randomUUID()
  const ownerPeer = await createPeerAdvertisement(owner, { workspaceId: workspace, endpoint: "owner", certificates: [owner.certificate] })
  const guestPeer = await createPeerAdvertisement(guest, { workspaceId: workspace, endpoint: "guest", certificates: [guest.certificate] })
  const grant = await createWorkspaceGrant(owner, workspace, guest.identity.personId, "editor")
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [ownerPeer] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: owner.identity.personId, localDeviceId: owner.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  evalSpy.mockImplementation(async (config, snapshot, checkpoint, request, now) => evaluateWorkspace(config, snapshot, checkpoint, request, now))
  await openInvitationReplica({ envelope, profile: owner, peer: ownerPeer, restore: true,
    invitationAuthority: plan, invitationRevision: null, assertActive() {} })
  const existingRevision = await defaultStorage.readWorkspaceRevision(workspace)
  const runtime = await openInvitationReplica({ envelope, profile: owner, peer: ownerPeer, restore: true,
    invitationAuthority: plan, invitationRevision: existingRevision ?? null, assertActive() {} })
  const handshake = { workspaceId: workspace, peer: { ...guestPeer, grant, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate] }, capabilities: workspacePeerCapabilities }
  await runtime.recordInvitation("invite", "guest", handshake)
  const revision = await defaultStorage.readWorkspaceRevision(workspace)
  await expect(openInvitationReplica({ envelope, profile: owner, peer: ownerPeer, restore: true,
    invitationAuthority: plan, invitationRevision: existingRevision ?? null, assertActive() {} })).rejects.toThrow(/changed/i)
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(revision)
  expect(await runtime.invitationGrant("invite", guest.identity.personId, guest.device.deviceId, "editor")).toEqual(grant)
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(revision)
  await runtime.recordInvitation("invite", "guest", handshake)
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(revision)
  await expect(runtime.invitationGrant("invite", guest.identity.personId, guest.device.deviceId, "visitor")).rejects.toThrow()
})

it("Given an accepted invitation, when authority changes later, then the live runtime uses the new checkpoint without reapplying preflight", async () => {
  const { planInvitationAuthority, createPeerAdvertisement } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("../../runtime/workspaceInvitation")
  const { persistRuntimeCheckpoint } = await import("../../runtime/workspaceCommit")
  const profile = await bootstrapIdentity("Invitation owner"), workspace = crypto.randomUUID()
  const envelope = { version: 1 as const, workspaceId: workspace, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: profile.identity.personId, localDeviceId: profile.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(profile, { workspaceId: workspace, endpoint: "owner", certificates: [profile.certificate] })
  const open = (invitationRevision: string | null) => openInvitationReplica({ envelope: { ...envelope, peers: [peer] }, profile, peer,
    restore: true, invitationAuthority: plan, invitationRevision, assertActive() {}, connect: async () => { throw new Error("unused") } })
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "invited-checkpoint", reviewPending: false, effects: [] }))
  await open(null)
  const db = await openWorkspaceJournal(), first = await defaultStorage.readWorkspaceRevision(workspace)
  await persistRuntimeCheckpoint(db, workspace, first!, { kind: "advance", bytes: "invited-checkpoint", checkWrite() {},
    projection: { bytes: Uint8Array.of(7), heads: ["saved"], state: { id: workspace, title: "Board", ownerPersonId: profile.identity.personId } },
    reviewPending: false }, () => {})
  const acceptedRevision = await defaultStorage.readWorkspaceRevision(workspace)
  const runtime = await open(acceptedRevision!)
  expect(runtime).toBeDefined()
  await persistRuntimeCheckpoint(db, workspace, acceptedRevision!, { kind: "advance", bytes: "new-authority-checkpoint",
    authorityFingerprint: "new-verified-authority", checkWrite() {} }, () => {})
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "new-authority-checkpoint", effects: [] }))
  await expect(runtime!.dispatch({ type: "tickPeers" }, { project: false })).resolves.toBeUndefined()
  expect(evalSpy.mock.calls.at(-1)?.[2]).toBe("new-authority-checkpoint")
})
