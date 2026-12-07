import { beforeEach, expect, it, vi } from "vitest"
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { receiveBlindReplicaHistory, type ReceiveContext } from "./blindReplicaHistoryReceive"

const ports = vi.hoisted(() => ({ active: vi.fn(), recover: vi.fn(), authority: vi.fn(), verify: vi.fn(), adopt: vi.fn(),
  archived: vi.fn(), archivedOlder: vi.fn(), worker: vi.fn(), baselineId: vi.fn() }))
vi.mock("../storage", () => ({ defaultStorage: { getVerifiedReceivedHistoryBaseline: ports.active,
  readWorkspaceBaselineId: ports.baselineId } }))
vi.mock("./peerHistoryArchiveClient", () => ({ receiveRustyHistoryInWorker: ports.worker }))
vi.mock("./historyBaselineStartup", () => ({ reverifyActiveHistoryForWorkspace: ports.recover }))
vi.mock("./peerStore", () => ({ peerStore: { getWorkspaceAuthority: ports.authority, getWorkspaceCredential: vi.fn() } }))
vi.mock("./browserPeerHistoryBaselineReceive", () => ({ activatePeerBrowserHistoryBaseline: ports.adopt }))
vi.mock("./archivedSnapshotCoverage", () => ({ isArchivedStorageSnapshot: ports.archived,
  isArchivedOlderStorageSnapshot: ports.archivedOlder }))
vi.mock("../product-replica", async original => ({ ...await original<Record<string, unknown>>(), verifyOwnerHistorySnapshot: ports.verify }))
beforeEach(() => {
  vi.resetAllMocks()
  ports.authority.mockResolvedValue({ scopeAuthoritySnapshot: { admitted: "workspace-authority" } })
})

function fixture() {
  const document = Uint8Array.of(7, 8)
  const signed = new TextEncoder().encode(JSON.stringify({ payload: { workspaceId: "board", baselineId: "A".repeat(43), historyEpoch: 1 } }))
  const wire = { signedJson: encodeBlindBytes(signed), document: "AQ", proofs: [{ objectId: "A".repeat(43), bytes: "Ag" }] }
  const merge = vi.fn()
  const readReplicaProgress = vi.fn().mockResolvedValue({})
  const context = { config: { workspaceId: "board" }, owner: "owner", guardIdentity: vi.fn(),
    readReplicaProgress, tincanban: { mergeAuthorizedWorkspace: merge } } as never as ReceiveContext
  return { context, document, wire, signed, merge, readReplicaProgress }
}

it("Given a repeated checkpoint received from storage, when a tail arrives, then reuse the existing Native basis", async () => {
  const f = fixture()
  const cached = { originalJson: () => f.signed }
  ports.active.mockResolvedValue(cached)
  await receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire)
  expect(f.merge).toHaveBeenCalledWith("board", f.document, {}, undefined, cached)
  expect(ports.verify).not.toHaveBeenCalled()
})

it("Given an older storage checkpoint, when its document is fully archived, then allow cursor progress without using its authority or archive route", async () => {
  const f = fixture()
  ports.active.mockResolvedValue({ originalJson: () => Uint8Array.of(2), envelope: () => ({ payload: { historyEpoch: 2 } }) })
  ports.archived.mockResolvedValue(true)
  await expect(receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire, "unused old archive route")).resolves.toBe("archived")
  expect(ports.archived).toHaveBeenCalledWith("board", "owner", f.document, f.context.guardIdentity, undefined)
  expect(f.merge).not.toHaveBeenCalled()
  expect(ports.adopt).not.toHaveBeenCalled()
  expect(ports.verify).not.toHaveBeenCalled()
})

it("Given an older storage checkpoint with a missing edit, when storage offers it, then reject it and preserve the active basis", async () => {
  const f = fixture()
  ports.active.mockResolvedValue({ originalJson: () => Uint8Array.of(2), envelope: () => ({ payload: { historyEpoch: 2 } }) })
  ports.archived.mockRejectedValue(new Error("Storage contains an edit outside this board's archived history"))
  await expect(receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire)).rejects.toThrow("outside this board's archived history")
  expect(f.merge).not.toHaveBeenCalled()
  expect(ports.adopt).not.toHaveBeenCalled()
})

it("Given a cold local checkpoint, when an older storage snapshot is covered, then avoid loading a Native handle on the window", async () => {
  const f = fixture()
  ports.archivedOlder.mockResolvedValue(true)
  await expect(receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire)).resolves.toBe("archived")
  expect(ports.archivedOlder).toHaveBeenCalledWith("board", "owner", f.document, 1, f.context.guardIdentity, undefined)
  expect(ports.recover).not.toHaveBeenCalled()
  expect(f.merge).not.toHaveBeenCalled()
})

it("Given storage paired the active checkpoint with a pre-compaction document, when its changes are already archived, then allow cursor progress", async () => {
  const f = fixture()
  ports.active.mockResolvedValue({ originalJson: () => f.signed })
  f.merge.mockRejectedValue(new Error("History tail does not descend from the verified compact basis"))
  ports.archived.mockResolvedValue(true)
  await expect(receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire)).resolves.toBe("archived")
  expect(ports.archived).toHaveBeenCalledWith("board", "owner", f.document, f.context.guardIdentity, undefined)
  expect(ports.adopt).not.toHaveBeenCalled()
})

it.each([undefined, "different-request"])("Given a saved upload, when storage offers a new checkpoint with rejection %s, then preserve the outbox and current basis", async rejectedRequestId => {
  const f = fixture()
  f.readReplicaProgress.mockResolvedValue({ pending: { requestId: "unconfirmed" } })
  await expect(receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire, undefined, rejectedRequestId)).rejects.toThrow("saved storage upload")
  expect(ports.adopt).not.toHaveBeenCalled()
  expect(f.merge).not.toHaveBeenCalled()
})

it("Given a new verified checkpoint, when storage offers its tail, then keep the installed Native handle alive", async () => {
  const f = fixture()
  const basis = { free: vi.fn() }
  ports.verify.mockReturnValue(basis)
  await receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire)
  expect(ports.verify).toHaveBeenCalledWith(f.wire, "board", { admitted: "workspace-authority" }, undefined, f.context.guardIdentity)
  expect(ports.adopt).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "board", candidate: basis }))
  expect(f.merge).toHaveBeenCalledWith("board", f.document, {}, undefined, basis)
  expect(basis.free).not.toHaveBeenCalled()
})

it("Given Rusty rejected the saved request, when storage offers a verified checkpoint, then allow adoption while keeping the request durable", async () => {
  const f = fixture()
  const progress = { pending: { requestId: "rejected" } }
  f.readReplicaProgress.mockResolvedValue(progress)
  const basis = { free: vi.fn() }
  ports.verify.mockReturnValue(basis)
  await receiveBlindReplicaHistory(f.context, "board", f.document, {}, f.wire, undefined, "rejected")
  expect(ports.adopt).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "board", candidate: basis }))
  expect(f.merge).toHaveBeenCalledWith("board", f.document, {}, undefined, basis)
  expect(progress.pending.requestId).toBe("rejected")
})

it("Given cold Rusty history, when the receive worker fails and retries, then only its installed baseline can admit the tail", async () => {
  const f = fixture()
  const baselineId = "A".repeat(43)
  const evidence = { authorization: "snapshot" }
  ports.worker.mockRejectedValueOnce(new Error("Rusty receive worker stopped")).mockResolvedValue({ state: "adopted", baselineId })
  ports.baselineId.mockResolvedValue(baselineId)
  vi.stubGlobal("window", {})
  try {
    const receive = () => receiveBlindReplicaHistory(f.context, "board", f.document, evidence, f.wire)
    await expect(receive()).rejects.toThrow("Rusty receive worker stopped")
    expect(f.merge).not.toHaveBeenCalled()
    expect(ports.recover).not.toHaveBeenCalled()
    expect(ports.verify).not.toHaveBeenCalled()
    f.merge.mockImplementation(async (...args) => { await args[5]() })
    await expect(receive()).resolves.toBe("admitted")
    expect(f.merge).toHaveBeenCalledWith("board", f.document, evidence, undefined, undefined, expect.any(Function))
    ports.baselineId.mockResolvedValue("B".repeat(43))
    await expect(receive()).rejects.toThrow("History basis changed")
  } finally { vi.unstubAllGlobals() }
})
