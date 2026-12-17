import { expect, it, vi } from "vitest"
import { DeviceSyncController } from "./deviceSyncController"

const hostModule = vi.hoisted(() => ({ loaded: vi.fn(), generate: vi.fn(async () => {}) }))
vi.mock("./deviceSyncHost", () => {
  hostModule.loaded()
  return {
    generateWorkspaceInvite: hostModule.generate,
    WorkspaceAdmissionFailure: class WorkspaceAdmissionFailure extends Error {},
  }
})

it("Given Sync controller starts, then do not load workspace invitation hosting until requested", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  expect(hostModule.loaded).not.toHaveBeenCalled()
  await controller.api().shutdown()
})

it("Given invitation generation starts, when Sync closes before the host loads, then cancel before invoking it", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  hostModule.generate.mockClear()
  const pending = controller.api().generateWorkspaceInvite()
  await controller.api().close()
  await pending

  expect(hostModule.generate).not.toHaveBeenCalled()
  await controller.api().shutdown()
})

it("Given the user explicitly generates a workspace invite, when initialization completes, then load and run the host", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  hostModule.loaded.mockClear()
  hostModule.generate.mockClear()

  await controller.api().generateWorkspaceInvite()

  expect(hostModule.generate).toHaveBeenCalledOnce()
  await controller.api().shutdown()
})
