import { beforeEach, expect, it, vi } from "vitest"
import { createBlindHistoryStoreHooks } from "./blindReplicaHistoryStore"
import type { ReceiveContext } from "./blindReplicaHistoryReceive"
import type { WorkspaceHistorySnapshot } from "../product-replica"

const mocks = vi.hoisted(() => ({ active: vi.fn(), readSnapshot: vi.fn() }))
vi.mock("../storage", () => ({ defaultStorage: { readWorkspaceBaselineId: mocks.active } }))
vi.mock("./peerHistoryArchiveClient", () => ({ readRustyHistorySnapshotInWorker: mocks.readSnapshot }))
vi.mock("./receivedHistoryBaselineRepository", () => ({
  readOwnerHistorySnapshot: () => { throw new Error("Rusty history opened the saved snapshot on the window") },
}))

function historyStore() {
  const context = { config: { workspaceId: "board" }, owner: "owner", guardIdentity: vi.fn() } as unknown as ReceiveContext
  return createBlindHistoryStoreHooks(context, async () => {})
}

const first: WorkspaceHistorySnapshot = { signedJson: "first", document: "AQ", proofs: [] }
const second: WorkspaceHistorySnapshot = { signedJson: "second", document: "Ag", proofs: [] }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.active.mockResolvedValue("first")
})

it("Given a failed Rusty snapshot worker, when publication retries, then only reuse a successful worker result for the active basis", async () => {
  mocks.readSnapshot.mockRejectedValueOnce(new Error("Cannot send Rusty history snapshot job")).mockResolvedValue(first)
  const read = historyStore().readHistoryBaseline!
  await expect(read("board")).rejects.toThrow("Cannot send Rusty history snapshot job")
  await expect(read("board")).resolves.toBe(first)
  await expect(read("board")).resolves.toBe(first)
  expect(mocks.readSnapshot).toHaveBeenCalledTimes(2)
})

it("Given the active archive basis changes while the worker is reading, when it returns, then discard the stale result", async () => {
  mocks.readSnapshot.mockImplementationOnce(async () => {
    mocks.active.mockResolvedValue("second")
    return first
  }).mockResolvedValue(second)
  const read = historyStore().readHistoryBaseline!
  await expect(read("board")).rejects.toThrow("Local board history changed before snapshot export")
  await expect(read("board")).resolves.toBe(second)
  expect(mocks.readSnapshot.mock.calls.map(([request]) => request.activeBaselineId)).toEqual(["first", "second"])
})
