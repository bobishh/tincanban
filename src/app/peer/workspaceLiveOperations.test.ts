import type { WorkspaceDeparture } from "@meta-uber/mesh-workspace"
import type * as ProofsModule from "../../domain/proofs"
import type * as AuthorityFence from "./workspacePeerAuthorityFence"
import { expect, it, vi } from "vitest"
import { workspaceLiveOperations } from "./workspaceLiveOperations"
vi.mock("../../domain/proofs", async importOriginal => ({ ...(await importOriginal<typeof ProofsModule>()), createWorkspaceGrant: vi.fn() }))
vi.mock("./workspaceOwnerSigning", () => ({ workspaceOwnerSigningContext: vi.fn() }))
vi.mock("./workspacePeerAuthorityFence", () => ({ assertPeerAuthorityCurrent: vi.fn(async () => {}) }))
vi.mock("./workspaceOwnerRevocation", () => ({ resumePendingWorkspaceAuthority: vi.fn(async () => {}),
  admittedWorkspaceDevices: vi.fn(async () => [{ person: "member", device: "device" }]) }))
it("Given a live SDK workspace, when board and chat change, then flush admitted peers and schedule payload delivery", async () => {
  const runtime = { peerEndpoints: vi.fn(async () => ["peer"]), flushPeer: vi.fn(async () => {}), dispatch: vi.fn(async () => {}) }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {})
  await operations.deliverBoard("board")
  await operations.deliverChat("board")
  expect(runtime.flushPeer).toHaveBeenCalledWith("peer")
  expect(runtime.dispatch).toHaveBeenCalledWith({ type: "peerPayloadChanged" }, { project: false })
  await expect(operations.deliverBoard("other")).rejects.toThrow(/runtime/i)
})

it.each([false, true])("Given navigator.onLine=%s, hide a pending SDK departure without waiting for a peer", async onLine => {
  const runtime = { departure: vi.fn(async () => ({ state: "pending", record: { signature: "signed" } })),
    peerEndpoints: vi.fn(async () => ["peer"]), flushPeer: vi.fn(async () => { throw new Error("Offline") }), syncMirror: vi.fn() }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, {} as never)
  vi.stubGlobal("navigator", { onLine })
  try {
    await operations.leaveWorkspace("board", false)
    expect(runtime.departure).toHaveBeenCalledOnce()
    expect(runtime.flushPeer).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

it("Given a pending signed departure after restart, when its receipt fails then succeeds, reuse the SDK record", async () => {
  let completed = false
  const runtime = { departure: vi.fn(async () => ({ state: completed ? "completed" : "pending", record: { signature: "signed" } })),
    peerEndpoints: vi.fn(async () => ["peer"]),
    flushPeer: vi.fn().mockRejectedValueOnce(new Error("Offline")).mockImplementationOnce(async () => { completed = true }),
    syncMirror: vi.fn(async () => { throw new Error("No mirror") }), dispatch: vi.fn() }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, {} as never)
  await expect(operations.leaveWorkspace("board")).rejects.toThrow("Offline")
  await operations.leaveWorkspace("board")
  expect(runtime.dispatch).not.toHaveBeenCalled()
  expect(runtime.flushPeer).toHaveBeenCalledTimes(2)
})

it("Given a denied departure delivery, when fallback is available, then preserve denial and do not send to mirror", async () => {
  const runtime = { departure: vi.fn(async () => ({ state: "pending", record: { signature: "signed" } })),
    peerEndpoints: vi.fn(async () => ["peer"]), flushPeer: vi.fn(async () => { throw new Error("Workspace access revoked") }),
    syncMirror: vi.fn(async () => {}) }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, {} as never)
  await expect(operations.leaveWorkspace("board")).rejects.toThrow("Workspace access revoked")
  expect(runtime.syncMirror).not.toHaveBeenCalled()
})

it("Given departure committed with pending projection, when leave retries, resume projection before reading the closed checkpoint", async () => {
  const { resumePendingWorkspaceAuthority } = await import("./workspaceOwnerRevocation")
  let pending = true
  vi.mocked(resumePendingWorkspaceAuthority).mockImplementationOnce(async () => { pending = false })
  const runtime = { departure: vi.fn(async () => {
    if (pending) throw new Error("Workspace recovery is pending")
    return { state: "completed", record: { signature: "signed" } }
  }) }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, {} as never)
  await operations.leaveWorkspace("board")
  expect(resumePendingWorkspaceAuthority).toHaveBeenCalledWith("board", expect.anything(), expect.any(Function))
})

it("Given departure delivery fails after durable CAS, when pending blocks inspection, retain the delivery failure", async () => {
  const runtime = { departure: vi.fn().mockResolvedValueOnce({ state: "pending", record: { signature: "signed" } })
    .mockRejectedValueOnce(new Error("Workspace recovery is pending")),
  peerEndpoints: vi.fn(async () => ["peer"]), flushPeer: vi.fn(async () => { throw new Error("Projection verification failed") }) }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, {} as never)
  await expect(operations.leaveWorkspace("board")).rejects.toThrow("Projection verification failed")
})

it.each(["renew", "promote"] as const)("Given a signed %s update and an offline device, retry delivers the same intent once", async action => {
  const { createWorkspaceGrant } = await import("../../domain/proofs")
  const { workspaceOwnerSigningContext } = await import("./workspaceOwnerSigning")
  const old = { signature: "old", payload: { personId: "member", workspaceId: "board", role: "visitor", accessEpoch: 1 } }
  const role = action === "promote" ? "editor" : "visitor"
  const next = { signature: "new", payload: { grantId: "new-grant", personId: "member", workspaceId: "board", role, accessEpoch: 2 } }
  vi.mocked(workspaceOwnerSigningContext).mockResolvedValue({} as never)
  vi.mocked(createWorkspaceGrant).mockResolvedValue(next as never)
  let confirmed = false
  const updates: Array<{ updateId: string; previous: typeof old; grant: typeof next }> = []
  const runtime = {
    admittedMemberGrants: vi.fn(async () => [old]), invitationMembers: vi.fn(async () => [{ person: "member", device: "device", grant: old }]),
    nextInvitationEpoch: vi.fn(async () => 2), grantUpdates: vi.fn(async () => updates),
    grantUpdateDelivery: vi.fn(async () => ({ generation: 1, confirmed })),
    recordGrantUpdate: vi.fn(async (updateId: string, previous: typeof old, grant: typeof next) => { updates.push({ updateId, previous, grant }) }),
    dispatch: vi.fn(async () => { confirmed = true }),
  }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, { identity: { personId: "owner" } } as never)
  const invoke = () => action === "promote" ? operations.promotePerson("board", "member") : operations.renewPersonAccess("board", "member")
  await expect(invoke()).resolves.toEqual({ pending: true })
  await expect(invoke()).resolves.toEqual({ pending: false })
  expect(runtime.recordGrantUpdate).toHaveBeenCalledTimes(1)
  expect(createWorkspaceGrant).toHaveBeenCalledWith(expect.anything(), "board", "member", role, 2, expect.anything())
})


it("keeps delivery pending for an admitted same-person device without an invitation receipt", async () => {
  const { createWorkspaceGrant } = await import("../../domain/proofs")
  const { workspaceOwnerSigningContext } = await import("./workspaceOwnerSigning")
  const { admittedWorkspaceDevices } = await import("./workspaceOwnerRevocation")
  vi.mocked(workspaceOwnerSigningContext).mockResolvedValue({} as never)
  const old = { signature: "old", payload: { personId: "member", workspaceId: "board", role: "visitor", accessEpoch: 1 } }
  const next = { signature: "new", payload: { grantId: "new-grant", personId: "member", workspaceId: "board", role: "editor", accessEpoch: 2 } }
  vi.mocked(createWorkspaceGrant).mockResolvedValue(next as never)
  vi.mocked(admittedWorkspaceDevices).mockResolvedValueOnce([{ person: "member", device: "invited" }, { person: "member", device: "enrolled" }])
    .mockResolvedValueOnce([{ person: "member", device: "invited" }, { person: "member", device: "enrolled" }])
  const runtime = { admittedMemberGrants: vi.fn(async () => [old]), invitationMembers: vi.fn(async () => [{ person: "member", device: "invited", grant: old }]),
    nextInvitationEpoch: vi.fn(async () => 2), grantUpdates: vi.fn(async () => []),
    grantUpdateDelivery: vi.fn(async (_id: string, device: string) => ({ generation: 1, confirmed: device === "invited" })),
    recordGrantUpdate: vi.fn(async () => {}) }
  const operations = workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, { identity: { personId: "owner" } } as never)
  await expect(operations.promotePerson("board", "member")).resolves.toEqual({ pending: true })
})

it("Given a source attachment ACK during departure signing, keep the exact admitted frontier and flush once after signing", async () => {
  const { withWorkspaceMutation } = await import("../../workspaceMutation")
  const { assertPeerAuthorityCurrent } = await import("./workspacePeerAuthorityFence")
  const fence = await vi.importActual<typeof AuthorityFence>("./workspacePeerAuthorityFence")
  const { bootstrapIdentity, resetIdentityStorageForTest, verifyEnvelope } = await import("../../domain/identity")
  const { createWorkspaceGrant } = await vi.importActual<typeof ProofsModule>("../../domain/proofs")
  const { peerStore } = await import("./peerStore")
  const pending = await import("../../recovery/pendingWorkspaceRecovery")
  const journal = await import("../../storageJournal")
  const worker = await import("../../runtime/workspaceDocumentWorkerClient")
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest()
  const guest = await bootstrapIdentity("Editor")
  const grant = await createWorkspaceGrant(owner, "board", guest.identity.personId, "editor")
  const credential = { version: 1 as const, workspaceId: "board", ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], epoch: 1,
    transportSecret: "secret", updatedAt: new Date().toISOString(), localGrant: grant }
  const file = { blobId: `blake3:${"a".repeat(64)}`, size: 2, name: "source", mediaType: "text/plain" }
  const admission = { revision: "v1", ownerPersonId: owner.identity.personId, authorityFingerprint: "signed",
    heads: ["head"], admissionKey: "scope", reviewEmpty: true }
  const runtime = { departure: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ state: "pending" })
      .mockResolvedValue({ state: "completed" }), dispatch: vi.fn<(event: { record: WorkspaceDeparture["record"] }) => Promise<void>>(), peerEndpoints: async () => ["peer"],
    flushPeer: vi.fn(() => withWorkspaceMutation("board", async () => {})) }
  vi.spyOn(pending, "assertNoPendingWorkspaceRecovery").mockResolvedValue(undefined)
  vi.spyOn(peerStore, "getWorkspaceCredential").mockResolvedValue(credential)
  vi.spyOn(peerStore, "getWorkspaceAuthority").mockResolvedValue(null)
  vi.spyOn(peerStore, "listPeers").mockResolvedValue([])
  vi.spyOn(journal, "readWorkspaceAdmission").mockImplementation(async () => ({ ...admission }))
  vi.spyOn(worker, "readStoredWorkspaceFiles").mockImplementation(() =>
    withWorkspaceMutation("board", async () => ({ heads: ["head"], files: [file] })))
  const readAuthority = vi.fn(async () => {
    void withWorkspaceMutation("board", async () => { admission.revision = "attachment-ack" })
    await new Promise(resolve => setTimeout(resolve, 0))
    return { fingerprint: "signed" }
  })
  vi.mocked(assertPeerAuthorityCurrent).mockImplementationOnce((id, heads) => fence.assertPeerAuthorityCurrent(id, heads, {
    readAdmission: journal.readWorkspaceAdmission, readAuthority, readRevision: async () => admission.revision,
  }))
  try {
    await workspaceLiveOperations(new Map([["board", runtime]]) as never, () => {}, guest).leaveWorkspace("board")
    expect(admission.revision).toBe("attachment-ack")
    expect(runtime.dispatch).toHaveBeenCalledOnce()
    const departure = runtime.dispatch.mock.calls[0]![0]
    expect(departure).toMatchObject({ type: "beginDeparture", record: { payload: { workspaceHeads: ["head"] } }, blobs: [file] })
    expect(await verifyEnvelope(departure.record, guest.device.publicKey)).toBe(true)
    expect(runtime.flushPeer).toHaveBeenCalledOnce()
  } finally { vi.restoreAllMocks(); resetIdentityStorageForTest() }
})
