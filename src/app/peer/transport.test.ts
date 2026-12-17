import { expect, it, vi } from "vitest"
import { withWorkspacePeerConnection, type SyncNode } from "./transport"

vi.mock("../../iroh", () => ({ meshIngressBudgetProfile: () => ({
  maxFrameBytes: () => 1024, maxInFlightBytesPerConnection: () => 2048, maxConcurrentFramesPerConnection: () => 2,
  maxTransferDeadlineMs: () => 5000, maxHeaderBytes: () => 64,
}) }))

it("Given concurrent boards on one device, when a request fails, then release that endpoint before retry without blocking another device", async () => {
  const close = vi.fn(async () => {})
  const dial = vi.fn(async (remoteEndpointId: string) => ({ remoteEndpointId, close })) as unknown as SyncNode["dial"]
  const send = (target: string, operation: () => Promise<void>) => withWorkspacePeerConnection({ dial }, target, () => {}, operation)
  const gate = Promise.withResolvers<void>()
  const first = send("phone", async () => { await gate.promise; throw new Error("offline") })
  const second = send("phone", async () => { expect(close).toHaveBeenCalledTimes(2) })
  await send("laptop", async () => {})
  expect(dial).toHaveBeenCalledTimes(2)
  gate.resolve()
  await expect(first).rejects.toThrow("offline")
  await second
  expect(close).toHaveBeenCalledTimes(3)
})
