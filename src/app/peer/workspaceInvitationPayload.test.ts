import { expect, it, vi } from "vitest"
import type { createIdentityWorkspaceReplicaPayload } from "../identity/identityWorkspaceReplicaPayload"
import { createInvitationPayload } from "./workspaceInvitationPayload"
const rusty = vi.hoisted(() => ({ read: vi.fn(async () => ["rusty"]), receive: vi.fn(async (_peer, payload) => payload === "rusty"),
  sendPeerPayload: vi.fn(async (_peer, send) => send("rusty")) }))
vi.mock("../identity/identityWorkspaceReplicaPayload", () => ({ createIdentityWorkspaceReplicaPayload: () => ({
  read: async () => [], receive: async () => false, send: async (_peer, send) => send("identity"),
} satisfies ReturnType<typeof createIdentityWorkspaceReplicaPayload>) }))
vi.mock("../rusty/rustyPeerPayload", () => ({ createRustyPeerPayload: () => rusty }))
it("Given verified peer payloads, when exchanging Rusty and chat, then route live messages to the chat handler", async () => {
  const readPeerChat = vi.fn(async () => ["chat"]), mergeChat = vi.fn(async () => {})
  const payload = createInvitationPayload("board", {} as never, { readPeerChat, mergeChat }, async () => {})
  const peer = { person: "person", device: "device" } as never
  expect(await payload.readPeerPayload(peer)).toEqual(["rusty", { kind: "chat", value: "chat" }])
  await payload.receivePeerPayload(peer, "rusty", async () => {})
  expect(mergeChat).not.toHaveBeenCalled()
  const ensureCurrent = vi.fn(async () => {})
  await payload.receivePeerPayload(peer, { kind: "chat", value: "hello" }, ensureCurrent)
  expect(mergeChat).toHaveBeenCalledExactlyOnceWith("board", "hello", false, "device", ensureCurrent)
})

it("Given Rusty preparation fails, when sending, then still deliver Identity and chat and report the failure", async () => {
  rusty.sendPeerPayload.mockRejectedValueOnce(new Error("Rusty unavailable"))
  const sent = vi.fn(async () => {})
  const payload = createInvitationPayload("board", {} as never, { readPeerChat: async () => ["chat"] }, async () => {})
  await expect(payload.sendPeerPayload({ person: "person", device: "device" } as never, sent)).rejects.toThrow("Rusty unavailable")
  expect(sent).toHaveBeenCalledWith("identity")
  expect(sent).toHaveBeenCalledWith({ kind: "chat", value: "chat" }, expect.any(Function))
})
