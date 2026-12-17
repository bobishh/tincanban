import { ref } from "vue"
import { afterEach, expect, it, vi } from "vitest"
import { connectWorkspaceJoin, isWorkspacePairingLocation, showWorkspaceJoinStep } from "./workspaceJoinBrowserView"
import { createDeviceSyncState } from "./deviceSyncState"
import * as telemetry from "../../diagnostics/telemetry"

const flow = vi.hoisted(() => vi.fn())
vi.mock("./workspaceJoinBrowserFlow", () => ({ connectWorkspaceJoin: flow }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it("Given a pairing URL, when startup inspects its route, then report route and fragment presence without exporting its URL or secret", () => {
  const record = vi.spyOn(telemetry, "record").mockImplementation(() => {})
  const prepare = vi.fn()
  try {
    expect(isWorkspacePairingLocation("https://example.test/pair#secret=private-invitation", prepare)).toBe(true)
    expect(record).toHaveBeenCalledWith("pairing.route.checked", { phase: "pairing", mode: "fragment_present" })
    expect(isWorkspacePairingLocation("https://example.test/pair", prepare)).toBe(false)
    expect(record).toHaveBeenLastCalledWith("pairing.route.checked", { phase: "pairing", mode: "fragment_absent" })
    expect(JSON.stringify(record.mock.calls)).not.toContain("private-invitation")
    expect(JSON.stringify(record.mock.calls)).not.toContain("https://")
  } finally { record.mockRestore() }
})

const invitation = { kind: "workspace-join", workspaces: [{ id: "board", title: "Shared board" }] } as Parameters<typeof connectWorkspaceJoin>[2]

it("Given a cold offline invitation, when accepting, then wait for connectivity and join once without another click", async () => {
  const network = { onLine: false }
  vi.stubGlobal("navigator", network)
  const state = createDeviceSyncState()
  await showWorkspaceJoinStep(state, invitation, [])
  expect(state.step.value).toBe("workspace-guest")
  const waitToReconnect = vi.fn().mockImplementation(() => {
    expect(state.step.value).toBe("workspace-reconnecting")
    expect(flow).not.toHaveBeenCalled()
    network.onLine = true
    return Promise.resolve()
  })
  const context = { state, currentRun: () => 1, waitToReconnect } as unknown as Parameters<typeof connectWorkspaceJoin>[0]
  await connectWorkspaceJoin(context, 1, invitation)
  expect(waitToReconnect).toHaveBeenCalledOnce()
  expect(flow).toHaveBeenCalledExactlyOnceWith(context, 1, invitation)
})

it("Given an online invitation, when preparing the guest code, then show progress before enabling acceptance without contacting the owner", async () => {
  vi.stubGlobal("navigator", { onLine: true })
  const state = createDeviceSyncState()
  const ready = showWorkspaceJoinStep(state, invitation, [])
  expect(state.step.value).toBe("workspace-guest-preparing")
  await ready
  expect(state.step.value).toBe("workspace-guest")
  expect(flow).not.toHaveBeenCalled()
})

it("Given a pending guest invitation, when replaced, then ignore its late preparation", async () => {
  vi.stubGlobal("navigator", { onLine: true })
  const state = createDeviceSyncState()
  state.parsedInvite.value = invitation
  const ready = showWorkspaceJoinStep(state, invitation, [])
  state.parsedInvite.value = null
  state.step.value = "members"
  await ready
  expect(state.step.value).toBe("members")
  expect(flow).not.toHaveBeenCalled()
})

it("Given an offline join waiting for connectivity, when cancelled, then never start the late join flow", async () => {
  vi.stubGlobal("navigator", { onLine: false })
  let run = 1
  const context = { state: { step: ref("workspace-guest-waiting") }, currentRun: () => run,
    waitToReconnect: () => { run = 2; return Promise.resolve() } } as unknown as Parameters<typeof connectWorkspaceJoin>[0]
  await connectWorkspaceJoin(context, 1, {} as Parameters<typeof connectWorkspaceJoin>[2])
  expect(flow).not.toHaveBeenCalled()
})
