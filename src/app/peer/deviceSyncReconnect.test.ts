import { expect, it, vi } from "vitest"
import { DeviceSyncController } from "./deviceSyncController"
const open = vi.hoisted(() => vi.fn())
vi.mock("./workspacePeerRuntime", () => ({ openWorkspacePeerSession: open }))
it("Given a persisted SDK peer session, when its transport ends, then reopen it without replacing the board", async () => {
  vi.useFakeTimers()
  try {
    let ended!: () => void
    const done = new Promise<void>(resolve => { ended = resolve })
    const close = vi.fn(async () => {})
    const node = { close }
    open.mockResolvedValueOnce({ workspaceIds: ["board"], node, session: { done, close, deliverBoard: vi.fn() } })
      .mockResolvedValueOnce({ workspaceIds: ["board"], node, session: { done: new Promise(() => {}), close, deliverBoard: vi.fn() } })
    const controller = new DeviceSyncController({ origin: () => "http://localhost" })
    await controller.api().startWorkspaceConnection()
    expect(open).toHaveBeenCalledTimes(1)
    ended()
    await vi.advanceTimersByTimeAsync(1500)
    expect(open).toHaveBeenCalledTimes(2)
    await controller.api().shutdown()
  } finally { vi.useRealTimers() }
})
