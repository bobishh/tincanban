import { expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"

it("Given an owner invitation, when recording and then inspecting a retry, then persist its SDK receipt with the checkpoint once", async () => {
  let checkpoint = { revision: 1, bytes: "initial" }
  const grant = { payload: { personId: "guest", role: "editor" }, signature: "signed" }
  const policy = { evaluateWorkspace: vi.fn(async (_config: string, _snapshot: string, bytes: string | undefined, request: string) => {
    const action = JSON.parse(request)
    if (action.type === "inspectInvitation") return JSON.stringify({ invitationGrant: bytes === "committed" ? grant : null, effects: [] })
    if (action.event.type === "recordInvitation") return JSON.stringify({ checkpoint: "committed", effects: [] })
    throw new Error("Unexpected request")
  }) }
  const store = { read: async () => checkpoint, compareAndSet: vi.fn(async (revision, bytes) => {
    if (revision !== checkpoint.revision) return false
    if (bytes !== checkpoint.bytes) checkpoint = { revision: checkpoint.revision + 1, bytes }
    return true
  }) }
  const runtime = new BrowserWorkspaceRuntime({ workspace: "board", config: {}, initialSnapshot: null, policy, storage: store,
    blobs: {} as never, connect: async () => { throw new Error("unused") }, handshake: () => ({}) })
  expect(await runtime.invitationGrant("invite", "guest", "device", "editor")).toBeUndefined()
  await runtime.recordInvitation("invite", "endpoint", { peer: { grant } })
  expect(await runtime.invitationGrant("invite", "guest", "device", "editor")).toEqual(grant)
  expect(checkpoint.revision).toBe(2)
})
