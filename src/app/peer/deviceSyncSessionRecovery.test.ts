import { afterEach, describe, expect, it, vi } from "vitest"
import { DeviceSyncController } from "./deviceSyncController"
import { WorkspaceAdmissionFailure } from "../../runtime/workspaceAdmissionFailure"

afterEach(() => vi.useRealTimers())

describe("workspace session recovery", () => {
  it.each([false, true])("restarts the SDK listener after a rejected session, even when cleanup fails: %s", async cleanupFails => {
    vi.useFakeTimers()
    let reject!: (error: Error) => void
    const session = {
      done: new Promise<void>((_, fail) => { reject = fail }),
      close: vi.fn(async () => { if (cleanupFails) throw new Error("cleanup failed") }),
    }
    const controller = new DeviceSyncController({ origin: () => "http://localhost" })
    const internal = controller as unknown as {
      node: { close: () => Promise<void> }
      attachLiveSession: (value: typeof session, run: number) => void
      startWorkspaceConnection: () => Promise<void>
    }
    internal.node = { close: async () => {} }
    const restart = vi.spyOn(internal, "startWorkspaceConnection").mockResolvedValue()
    internal.attachLiveSession(session, 0)
    reject(new Error("transport disconnected"))
    await vi.advanceTimersByTimeAsync(1001)
    expect(session.close).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledOnce()
    expect(controller.api().meshDiagnostic.value).toContain("transport disconnected")
  })

  it("keeps the admission failure visible while reconnecting", async () => {
    vi.useFakeTimers()
    let reject!: (error: Error) => void
    const session = { done: new Promise<void>((_, fail) => { reject = fail }), close: vi.fn(async () => {}) }
    const controller = new DeviceSyncController({ origin: () => "http://localhost" })
    const internal = controller as unknown as {
      node: { close: () => Promise<void> }
      attachLiveSession: (value: typeof session, run: number) => void
      startWorkspaceConnection: () => Promise<void>
    }
    internal.node = { close: async () => {} }
    vi.spyOn(internal, "startWorkspaceConnection").mockResolvedValue()
    internal.attachLiveSession(session, 0)
    reject(new WorkspaceAdmissionFailure(new Error("Snapshot preparation failed")))
    await vi.advanceTimersByTimeAsync(1001)
    expect(controller.api().step.value).toBe("error")
    expect(controller.api().error.value).toBe("Snapshot preparation failed")
  })

  it("restarts the listener after an invalid peer record without hiding its diagnostic", async () => {
    vi.useFakeTimers()
    let reject!: (error: Error) => void
    const session = { done: new Promise<void>((_, fail) => { reject = fail }), close: vi.fn(async () => {}) }
    const controller = new DeviceSyncController({ origin: () => "http://localhost" })
    const internal = controller as unknown as {
      node: { close: () => Promise<void> }
      attachLiveSession: (value: typeof session, run: number) => void
      startWorkspaceConnection: () => Promise<void>
    }
    internal.node = { close: async () => {} }
    const restart = vi.spyOn(internal, "startWorkspaceConnection").mockResolvedValue()
    internal.attachLiveSession(session, 0)
    reject(new Error("Invalid workspace grant signature"))
    await vi.advanceTimersByTimeAsync(1001)
    expect(restart).toHaveBeenCalledOnce()
    expect(controller.api().meshDiagnostic.value).toContain("Invalid workspace grant signature")
  })
})
