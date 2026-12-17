import { expect, it, vi } from "vitest"
import { createDeviceSyncController } from "./deviceSyncController"

const open = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("./workspacePeerRuntime", () => ({ openWorkspacePeerSession: open }))

it("Given workspace sync could not open offline, when the network returns, then retry the existing session only while enabled", async () => {
  open.mockClear()
  vi.stubGlobal("window", new EventTarget())
  const sync = createDeviceSyncController({ origin: () => "http://localhost" })
  try {
    await sync.startWorkspaceConnection()
    expect(open).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event("online"))
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    await sync.stopLiveSync()
    window.dispatchEvent(new Event("online"))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(open).toHaveBeenCalledTimes(2)
  } finally { await sync.shutdown(); vi.unstubAllGlobals() }
})
