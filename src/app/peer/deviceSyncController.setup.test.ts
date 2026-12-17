import { expect, it } from "vitest"
import { DeviceSyncController } from "./deviceSyncController"

it("Given the application opens without an active peer session, when creating the sync API, then initialize real identity recovery lazily", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  expect(controller.api().recoverIdentityWorkspaces).toBeTypeOf("function")
  await expect(controller.api().recoverIdentityWorkspaces(["board"])).rejects.toThrow(/recovery is unavailable/i)
})

it("Given an application without an owner reconnect session, when it shuts down, then release the initialized recovery provider", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  await expect(controller.api().shutdown()).resolves.toBeUndefined()
})
