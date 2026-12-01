import { afterEach, expect, it, vi } from "vitest"
import { defaultStorage } from "../storage"
import { createHistoryCompactionAction } from "./privateHistoryCompactionAction"
import { createReplicationState } from "./privateReplicationState"
import type { BlindReplicaConfig } from "./blindReplication"

const archive = vi.hoisted(() => vi.fn())
vi.mock("./peerHistoryCapture", () => ({ archiveWorkspaceHistoryLocally: archive }))
afterEach(() => { vi.restoreAllMocks(); archive.mockReset() })

it("Given a failed storage sync, when the owner archives locally, then activate the saved basis independently of storage", async () => {
  const state = createReplicationState()
  state.configs.value = [{ workspaceId: "board" } as BlindReplicaConfig]
  state.error.value = "Storage request timed out"
  state.busy.value = true
  const guard = vi.fn(), replica = vi.fn()
  const transitionId = crypto.randomUUID()
  const ensureProgress = vi.spyOn(defaultStorage, "ensureHistoryProgress").mockResolvedValue({
    id: "board", workspaceId: "board", baselineId: null, admittedChanges: 1, encodedBytes: 1,
  })
  vi.spyOn(defaultStorage, "claimHistoryTransitionId").mockImplementation(async () => {
    expect(ensureProgress).toHaveBeenCalledWith("board")
    return { transitionId, previousBaselineId: null }
  })
  const switchWorkspace = vi.fn(async () => undefined)
  const complete = vi.spyOn(defaultStorage, "completeHistoryTransition").mockImplementation(async () => {
    expect(switchWorkspace).toHaveBeenCalledWith("board")
  })
  const lifecycle = { identity: () => "owner", epoch: () => 1, disposed: () => false, reload: vi.fn(), syncNow: vi.fn() }
  const compact = createHistoryCompactionAction({ getActiveDoc: () => ({ id: "board" }), switchWorkspace } as never,
    state, { captureSession: () => guard, replica } as never, lifecycle, new Set())
  await compact("board")
  expect(archive).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "board", transitionId, previousBaselineId: null }))
  expect(complete).toHaveBeenCalledWith("board", transitionId)
  expect(replica).not.toHaveBeenCalled()
  expect(state.busy.value).toBe(true)
  expect(state.archiving.value).toBe(false)
  expect(state.historyNotices.value.board).toBe("Older history archived. Previous versions remain available.")
})
