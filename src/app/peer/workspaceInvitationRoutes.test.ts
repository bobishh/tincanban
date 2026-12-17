import "fake-indexeddb/auto"
import { expect, it } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { verifyWorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import { createInvitationRoutes } from "./workspaceInvitationRoutes"

it("Given an unjoined identity, when requesting routes, then sign each route for the current endpoint and device", async () => {
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("Joining device")
  const routes = await createInvitationRoutes(["a", "b"], "endpoint", "tab", profile)
  const verified = await Promise.all(routes.map(route => verifyWorkspaceMemberBundle(route)))
  expect(verified.map(route => route.advertisement.payload.workspaceId)).toEqual(["a", "b"])
  expect(verified.every(route => route.advertisement.payload.endpoint === "endpoint" && route.advertisement.payload.deviceId === profile.device.deviceId)).toBe(true)
})
