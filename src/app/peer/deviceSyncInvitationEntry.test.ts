import type * as WorkspaceJoinBrowserViewModule from "./workspaceJoinBrowserView"
import { expect, it, vi } from "vitest"
import { DeviceSyncController } from "./deviceSyncController"
import { ref } from "vue"

const peerRuntime = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock("./workspacePeerRuntime", () => ({ openWorkspacePeerSession: peerRuntime.open }))

vi.mock("./workspaceJoinBrowserView", async importOriginal => ({
  ...await importOriginal<typeof WorkspaceJoinBrowserViewModule>(),
  connectWorkspaceJoin: vi.fn(async () => {}),
}))

it("opens an invitation and invokes the guest join on acceptance", async () => {
  const { connectWorkspaceJoin } = await import("./workspaceJoinBrowserView")
  const controller = new DeviceSyncController({ origin: () => "http://localhost", workspaceStore: { activate: vi.fn() } as never })
  const invite = { kind: "workspace-join", workspaces: [{ id: "board", title: "Board" }], expiresAt: "2099-01-01T00:00:00.000Z" }
  const internal = controller as unknown as { showInviteStep(value: typeof invite): Promise<void>; state: { parsedInvite: { value: typeof invite } } }
  await internal.showInviteStep(invite)
  expect(controller.api().step.value).toBe("workspace-guest")
  internal.state.parsedInvite.value = invite
  await controller.api().acceptWorkspaceJoin()
  expect(connectWorkspaceJoin).toHaveBeenCalledOnce()
})

it("reopens existing boards when a second-board join is cancelled", async () => {
  const { connectWorkspaceJoin } = await import("./workspaceJoinBrowserView")
  const pending = Promise.withResolvers<void>()
  vi.mocked(connectWorkspaceJoin).mockImplementationOnce(() => pending.promise)
  const controller = new DeviceSyncController({ origin: () => "http://localhost", workspaceStore: { activate: vi.fn() } as never })
  const internal = controller as unknown as { state: { parsedInvite: { value: unknown } }; liveSession: unknown;
    stopNode: (reason: string) => Promise<void>; startWorkspaceConnection: () => Promise<void> }
  internal.state.parsedInvite.value = { kind: "workspace-join", workspaces: [{ id: "second", title: "Second" }], expiresAt: "2099-01-01T00:00:00.000Z" }
  internal.liveSession = { close: async () => {} }
  vi.spyOn(internal, "stopNode").mockImplementation(async () => { internal.liveSession = undefined })
  const restart = vi.spyOn(internal, "startWorkspaceConnection").mockResolvedValue()
  const joining = controller.api().acceptWorkspaceJoin()
  await vi.waitFor(() => expect(connectWorkspaceJoin).toHaveBeenCalled())
  await controller.api().close()
  pending.reject(new Error("Workspace join was cancelled"))
  await joining
  expect(restart).toHaveBeenCalledOnce()
})

it.each([false, true])("reopens admitted boards while the second invitation dialog is open (declined: %s)", async declined => {
  peerRuntime.open.mockClear()
  const { connectWorkspaceJoin } = await import("./workspaceJoinBrowserView")
  const available = ref([{ id: "first", title: "First" }])
  vi.mocked(connectWorkspaceJoin).mockImplementationOnce(async ({ state }) => {
    if (declined) throw new Error("Invitation declined")
    available.value = [...available.value, { id: "second", title: "Second" }]
    state.step.value = "workspace-guest-done"
  })
  peerRuntime.open.mockResolvedValueOnce(undefined)
  const controller = new DeviceSyncController({ origin: () => "http://localhost", availableWorkspaces: available,
    workspaceStore: { activate: vi.fn() } as never })
  const internal = controller as unknown as { state: { parsedInvite: { value: unknown }; revokedWorkspaceIds: { value: string[] } }; liveSession: unknown;
    identityPeerRecovery: { start(): Promise<void> } }
  const publish = vi.spyOn(internal.identityPeerRecovery, "start").mockResolvedValue()
  controller.api().isOpen.value = true
  internal.state.parsedInvite.value = { kind: "workspace-join", workspaces: [{ id: "second", title: "Second" }], expiresAt: "2099-01-01T00:00:00.000Z" }
  const close = vi.fn(async () => {})
  internal.state.revokedWorkspaceIds.value = ["first", "second"]
  internal.liveSession = { close }
  await controller.api().acceptWorkspaceJoin()
  expect(close).toHaveBeenCalledOnce()
  expect(controller.api().isWorkspaceAccessRevoked("first")).toBe(true)
  expect(controller.api().isWorkspaceAccessRevoked("second")).toBe(declined)
  expect(publish).toHaveBeenCalledTimes(declined ? 0 : 1)
  expect(controller.api().step.value).toBe(declined ? "error" : "workspace-guest-done")
  expect(peerRuntime.open).toHaveBeenCalledOnce()
  expect(peerRuntime.open).toHaveBeenCalledWith(expect.objectContaining({ availableWorkspaceIds: declined ? ["first"] : ["first", "second"] }))
})

it("reopens persisted board routes even when startup has not attached a session yet", async () => {
  peerRuntime.open.mockClear()
  const { connectWorkspaceJoin } = await import("./workspaceJoinBrowserView")
  const { peerStore } = await import("./peerStore")
  const credentials = vi.spyOn(peerStore, "listWorkspaceCredentials").mockResolvedValue([{ workspaceId: "first" }] as never)
  vi.mocked(connectWorkspaceJoin).mockResolvedValueOnce(undefined)
  peerRuntime.open.mockResolvedValueOnce(undefined)
  const controller = new DeviceSyncController({ origin: () => "http://localhost", availableWorkspaces: ref([{ id: "first", title: "First" }]),
    workspaceStore: { activate: vi.fn() } as never })
  const internal = controller as unknown as { state: { parsedInvite: { value: unknown } } }
  internal.state.parsedInvite.value = { kind: "workspace-join", workspaces: [{ id: "second", title: "Second" }], expiresAt: "2099-01-01T00:00:00.000Z" }
  await controller.api().acceptWorkspaceJoin()
  expect(peerRuntime.open).toHaveBeenCalledWith(expect.objectContaining({ availableWorkspaceIds: ["first"] }))
  credentials.mockRestore()
})

it("keeps the participant listener current while preparing an owner reconnect link", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost", activeWorkspaceId: () => "shared",
    workspaceStore: { activate: vi.fn() } as never, ownerReconnect: {} as never })
  const internal = controller as unknown as { run: number; liveSession: unknown; getProfile(): Promise<never> }
  internal.liveSession = { close: vi.fn() }
  vi.spyOn(internal, "getProfile").mockRejectedValue(new Error("Device is offline"))
  const activeRun = internal.run
  await controller.api().startOwnerReconnect()
  expect(controller.api().step.value).toBe("error")
  expect(internal.run).toBe(activeRun)
})

it("Given a revoked saved device, when opening another invitation, then offer renewal before rejoining", async () => {
  const { peerStore } = await import("./peerStore")
  const fence = await import("./workspacePeerAuthorityFence")
  const sdk = await import("./workspaceConnectionState")
  const activate = vi.fn()
  const controller = new DeviceSyncController({ origin: () => "http://localhost", availableWorkspaces: ref([{ id: "board", title: "Board" }]),
    workspaceStore: { activate } as never })
  const invite = { kind: "workspace-join", issuerPersonId: "owner", workspaces: [{ id: "board", title: "Board" }] }
  const internal = controller as unknown as { reopenSavedWorkspace(input: typeof invite): Promise<boolean>
    showInviteStep(input: typeof invite): Promise<void>; state: { canRenewDevice: { value: boolean } }; getProfile(): Promise<never> }
  internal.state.canRenewDevice.value = true
  vi.spyOn(internal, "getProfile").mockResolvedValue({ identity: { personId: "guest" }, device: { deviceId: "revoked" } } as never)
  vi.spyOn(fence, "assertPeerAuthorityCurrent").mockResolvedValue()
  vi.spyOn(peerStore, "getWorkspaceCredential").mockResolvedValue({ ownerPersonId: "owner" } as never)
  vi.spyOn(sdk, "isDeviceRevoked").mockReturnValue(true)
  expect(await internal.reopenSavedWorkspace(invite)).toBe(false)
  expect(activate).not.toHaveBeenCalled()
  await internal.showInviteStep(invite)
  expect(controller.api().step.value).toBe("workspace-reconnect-confirm")
})

it("Given a failed join, when the issuer reports revoked access, then do not retire an existing board on a message alone", async () => {
  const { connectWorkspaceJoin } = await import("./workspaceJoinBrowserView")
  vi.mocked(connectWorkspaceJoin).mockRejectedValueOnce(new Error("Device access revoked"))
  const controller = new DeviceSyncController({ origin: () => "http://localhost", workspaceStore: { activate: vi.fn() } as never })
  const internal = controller as unknown as { state: { parsedInvite: { value: unknown } } }
  internal.state.parsedInvite.value = { kind: "workspace-join", workspaces: [{ id: "board", title: "Board" }], expiresAt: "2099-01-01T00:00:00.000Z" }
  await controller.api().acceptWorkspaceJoin()
  expect(controller.api().step.value).toBe("error")
  expect(controller.api().isWorkspaceAccessRevoked("board")).toBe(false)
})
