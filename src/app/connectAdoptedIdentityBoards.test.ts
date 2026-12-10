import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { readFile } from "node:fs/promises"
import { createWorkspaceDoc } from "../domain/seeds"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceStorage } from "../storage"
import type * as MeshIdentity from "@meta-uber/mesh-identity"
const f = vi.hoisted(() => ({ root: vi.fn(), configs: [] as Array<Record<string, unknown>>, connect: vi.fn(), push: vi.fn(), sync: vi.fn() }))
vi.mock("../storage", () => ({ defaultStorage: { loadPersonalRoot: f.root } }))
vi.mock("../domain/identityProfileRoot", () => ({ rootIdentityProfileState: vi.fn(async () => ({})) }))
vi.mock("@meta-uber/mesh-identity", async importOriginal => ({ ...await importOriginal<typeof MeshIdentity>(),
  identityProfileRustyServicePins: () => [{ origin: "https://rusty.example", servicePublicKey: "service-key" }] }))
vi.mock("../sync/privateReplicaRepository", () => ({ getReplicaConfigurations: async () => f.configs,
  getIdentityReplicaConfigurations: async () => [{ purpose: "identity", origin: "https://rusty.example" }] }))
vi.mock("../sync/replicaConnections", () => ({ connectWorkspaceReplica: f.connect }))
vi.mock("../sync/workspaceMirrorReplica", () => ({ createWorkspaceMirrorReplica: () => ({
  sync: async () => { await f.push(); return true },
}) }))
vi.mock("../sync/identityReplicaStore", () => ({ createIdentityReplica: () => ({ sync: f.sync }) }))
import { connectAdoptedIdentityBoards } from "./connectAdoptedIdentityBoards"
import { createSyncActions } from "../stateSyncActions"

beforeEach(() => {
  vi.clearAllMocks()
  f.configs = []
  f.root.mockResolvedValue({ identity: { personId: "bo" }, workspaces: { "added-board": { workspaceId: "added-board", forgotten: false } } })
  f.connect.mockImplementation(async () => { f.configs.push({ workspaceId: "added-board", origin: "https://rusty.example" }) })
  f.push.mockResolvedValue(undefined)
  f.sync.mockResolvedValue(true)
})
function app(role = "owner") {
  return { getCurrentProfile: () => ({ identity: { personId: "bo" } }),
    readWorkspaceSummary: async (id: string) => ({ id, ownerPersonId: "previous-local-person" }),
    getWorkspaceRole: vi.fn(async () => role) }
}
it("Given an explicitly adopted local board and approved Rusty pin, when finishing sign-in, then store its contents before publishing the updated catalog", async () => {
  const order: string[] = []
  f.push.mockImplementation(async () => { order.push("board") })
  f.sync.mockImplementation(async () => { order.push("catalog"); return true })
  await connectAdoptedIdentityBoards(app() as never, () => {})
  expect(f.connect).toHaveBeenCalledOnce()
  expect(f.connect.mock.calls[0]?.[4]).toEqual({ allowNewScopeAfterRemoval: false })
  expect(order).toEqual(["board", "catalog"])
})
it("Given a visited foreign board, when signing in, then never claim it or provision owner storage", async () => {
  await connectAdoptedIdentityBoards(app("visitor") as never, () => {})
  expect(f.connect).not.toHaveBeenCalled()
  expect(f.push).not.toHaveBeenCalled()
})
it("Given adopted-board delivery fails, when finishing sign-in, then expose the failure before claiming catalog delivery", async () => {
  f.push.mockRejectedValueOnce(new Error("Rusty unreachable"))
  await expect(connectAdoptedIdentityBoards(app() as never, () => {})).rejects.toThrow("Rusty unreachable")
  expect(f.sync).not.toHaveBeenCalled()
})

it("Given delivery failed after connection was saved, when sign-in retries, then deliver the existing connection and catalog", async () => {
  f.configs = [{ workspaceId: "added-board", origin: "https://rusty.example" }]
  await connectAdoptedIdentityBoards(app() as never, () => {})
  expect(f.connect).toHaveBeenCalledOnce()
  expect(f.push).toHaveBeenCalledOnce()
  expect(f.sync).toHaveBeenCalledOnce()
})


beforeAll(async () => {
  await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"))
})
it.each(["owner", "visitor"])("Given adopted-board role %s, when checking its immutable owner before delivery, then release the native copy on both paths", async role => {
  const state = app(role), actions = createSyncActions()
  const allocated: Automerge.Doc<WorkspaceDocumentV2>[] = []
  const storage = { loadWorkspaceDoc: async () => {
    const doc = Automerge.from(createWorkspaceDoc("added-board", "Added board", "previous-local-person", "blank"))
    allocated.push(doc)
    return { doc, heads: Automerge.getHeads(doc) }
  } } as unknown as WorkspaceStorage
  state.readWorkspaceSummary = id => actions.readWorkspaceSummary(id, { storage })
  const live = () => allocated.filter(doc => {
    try { Automerge.getHeads(doc); return true } catch { return false }
  })
  try {
    await connectAdoptedIdentityBoards(state as never, () => {})
    expect(allocated).toHaveLength(1)
    expect(live()).toHaveLength(0)
    expect(f.connect).toHaveBeenCalledTimes(role === "owner" ? 1 : 0)
  } finally { for (const doc of live()) Automerge.free(doc) }
})
