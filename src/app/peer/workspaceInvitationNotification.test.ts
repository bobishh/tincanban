import { expect, it, vi } from "vitest"
import { openInvitationReplica } from "../../runtime/workspaceInvitation"
import { workspacePayloadCapability } from "@meta-uber/mesh-workspace"
const reconcile = vi.hoisted(() => vi.fn(async () => {}))
const opened = vi.hoisted(() => vi.fn<(input: { notify: () => void }) => Promise<object>>(async () => ({})))
vi.mock("../../runtime/browserWorkspaceEngine", () => ({ openBrowserWorkspaceEngine: opened }))
vi.mock("../../statePersistence", () => ({ reconcile }))
vi.mock("./peerStore", () => ({ peerStore: { getWorkspaceCredential: vi.fn(async () => null) } }))
it("Given a peer checkpoint update, when SDK publishes its projection, then refresh that workspace in the application", async () => {
  const envelope = { workspaceId: "board", ownerPersonId: "owner" }
  await openInvitationReplica({ envelope: envelope as never, profile: {} as never, peer: {} as never, assertActive() {} })
  opened.mock.calls[0]![0].notify()
  await vi.waitFor(() => expect(reconcile).toHaveBeenCalledWith(expect.anything(), true, "board"))
})

it("Given an invitation runtime with peer payloads, when its local handshake is built, then it advertises the SDK payload capability", async () => {
  const envelope = { workspaceId: "board", ownerPersonId: "owner" }
  await openInvitationReplica({ envelope: envelope as never, profile: {} as never, peer: {} as never,
    payload: {} as never, assertActive() {} })
  const input = opened.mock.lastCall![0] as unknown as { handshake(): { capabilities: string[] } }
  expect(input.handshake().capabilities).toContain(workspacePayloadCapability)
})

it("Given a live guest, only the SDK departure receipt retires the runtime and permits local cleanup", async () => {
  const { workspacePeerRegistry } = await import("./workspacePeerRuntime")
  const { defaultStorage } = await import("../../storage")
  const cleanup = vi.spyOn(defaultStorage, "clearDepartedWorkspaceCopy").mockResolvedValue(undefined)
  const registry = workspacePeerRegistry({} as never, () => {})
  const envelope = { workspaceId: "board", ownerPersonId: "owner" }
  const stop = vi.fn()
  opened.mockResolvedValueOnce({ stop })
  try {
    const runtime = await openInvitationReplica({ envelope: envelope as never, profile: {} as never, peer: {} as never,
      assertActive() {}, onDeparted: registry.onDeparted })
    registry.runtimes.set("board", runtime)
    const input = opened.mock.lastCall![0] as unknown as { onEffect(effect: { type: string }): Promise<void> }
    await input.onEffect({ type: "recoverWorkspace" })
    expect(cleanup).not.toHaveBeenCalled()
    expect(registry.runtimes.get("board")).toBe(runtime)
    await input.onEffect({ type: "departed" })
    expect(stop).toHaveBeenCalledOnce()
    expect(registry.runtimes.has("board")).toBe(false)
    expect(registry.departed.has("board")).toBe(true)
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("board")
  } finally { cleanup.mockRestore() }
})
