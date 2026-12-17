import { expect, it, vi } from "vitest"
import { ref } from "vue"
import { DeviceSyncController } from "./deviceSyncController"
import type { LocalProfile } from "../../domain/identity"
import type { DeviceSyncState } from "./deviceSyncState"

type ControllerHarness = { state: DeviceSyncState; attachLiveSession: (session: unknown, run: number) => void;
  node: { close: () => Promise<void> }; run: number; handoffDirectNode: (reason: string) => Promise<void> }
const harness = (controller: DeviceSyncController) => controller as unknown as ControllerHarness

const handoff = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock("./workspacePeerRuntime", () => ({ openWorkspacePeerSession: handoff.open }))

it("Given an admitted workspace session, when its dialog closes and that board changes, then keep the SDK session and deliver to its workspace", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  const deliverBoard = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const session = { done: new Promise<void>(() => {}), close, deliverBoard }
  ;harness(controller).state.selectedWorkspaceIds.value = ["joined"]
  ;harness(controller).attachLiveSession(session, 0)
  await controller.api().close()
  await controller.api().deliverBoard({ workspaceId: "joined" })
  expect(deliverBoard).toHaveBeenCalledWith("joined")
  expect(close).not.toHaveBeenCalled()
})

it("Given an admitted device on one workspace, when removing it, then reject another scope before writing", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost", availableWorkspaces: ref([
    { id: "joined", title: "Joined" }, { id: "other", title: "Other" },
  ]) })
  const { peerStore } = await import("./peerStore")
  const authority = vi.spyOn(peerStore, "getWorkspaceAuthority").mockImplementation(async id => ({
    workspaceId: id, ownerPersonId: "owner", ownerPublicKey: "owner-key",
  }) as never)
  const internal = controller as unknown as { getProfile: () => Promise<LocalProfile> }
  vi.spyOn(internal, "getProfile").mockResolvedValue({ identity: { personId: "owner", publicKey: "owner-key" } } as LocalProfile)
  const revokeDevice = vi.fn(async () => {})
  const session = { done: new Promise<void>(() => {}), close: vi.fn(async () => {}), revokeDevice,
    admittedDevices: vi.fn(async (id: string) => id === "joined" ? [{ person: "member", device: "phone" }] : []) }
  ;harness(controller).state.selectedWorkspaceIds.value = ["joined", "other"]
  ;harness(controller).attachLiveSession(session, 0)
  await expect(controller.api().removeDevice("member", "phone", ["joined", "other"])).rejects.toThrow(/binding/i)
  expect(revokeDevice).not.toHaveBeenCalled()
  session.admittedDevices.mockClear()
  await controller.api().removeDevice("member", "phone", ["joined"])
  expect(session.admittedDevices).toHaveBeenCalledExactlyOnceWith("joined", "member")
  expect(revokeDevice).toHaveBeenCalledWith("joined", "member", "phone")
  authority.mockRestore()
  await controller.api().shutdown()
})

it("Given an admitted workspace, when departure delivery fails, then retain it and retry before retiring the UI", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost", activeWorkspaceId: () => "joined" })
  const leaveWorkspace = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(undefined)
  const session = { done: new Promise<void>(() => {}), close: vi.fn(async () => {}), leaveWorkspace }
  ;harness(controller).state.selectedWorkspaceIds.value = ["joined"]
  ;harness(controller).attachLiveSession(session, 0)
  await expect(controller.api().leaveWorkspace("joined")).rejects.toThrow("Offline")
  expect(controller.api().isWorkspaceLive("joined")).toBe(true)
  await controller.api().leaveWorkspace("joined")
  expect(controller.api().isWorkspaceLive("joined")).toBe(false)
  expect(controller.api().isWorkspaceAccessRevoked("joined")).toBe(true)
  await controller.api().leaveMesh(false)
  expect(leaveWorkspace).toHaveBeenCalledTimes(2)
  await controller.api().shutdown()
})

it("Given an owned workspace, when ownership delivery fails, then retry the same recipient before reporting success", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost", activeWorkspaceId: () => "joined" })
  const transferOwnership = vi.fn().mockRejectedValueOnce(new Error("Receipt unavailable")).mockResolvedValueOnce(undefined)
  const session = { done: new Promise<void>(() => {}), close: vi.fn(async () => {}), transferOwnership }
  ;harness(controller).state.selectedWorkspaceIds.value = ["joined"]
  ;harness(controller).attachLiveSession(session, 0)
  await expect(controller.api().transferOwnership("member")).rejects.toThrow("Receipt unavailable")
  await controller.api().transferOwnership("member")
  expect(transferOwnership).toHaveBeenNthCalledWith(1, "joined", "member")
  expect(transferOwnership).toHaveBeenNthCalledWith(2, "joined", "member")
  await controller.api().shutdown()
})

it("Given an enrollment connection, when handing off, then start the listener without closing the pairing node or changing its run", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  const closeNode = vi.fn(async () => {})
  const node = { close: closeNode }
  const session = { done: new Promise<void>(() => {}), close: vi.fn(async () => {}) }
  handoff.open.mockResolvedValueOnce({ node, session, workspaceIds: ["joined"] })
  const internal = harness(controller)
  internal.node = node
  internal.run = 7
  internal.state.isOpen.value = true
  internal.state.parsedInvite.value = { kind: "device-enrollment" } as never
  await internal.handoffDirectNode("Enrollment finished")
  expect(handoff.open).toHaveBeenCalledWith(expect.objectContaining({ node }))
  expect(internal.run).toBe(7)
  expect(closeNode).not.toHaveBeenCalled()
  await controller.api().shutdown()
})
