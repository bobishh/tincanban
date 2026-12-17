import { beforeEach, expect, test, vi } from "vitest"

const f = vi.hoisted(() => ({ sync: vi.fn(), open: vi.fn(), access: vi.fn(), attachments: vi.fn() }))
vi.mock("../../runtime/browserWorkspaceEngine", () => ({ openBrowserWorkspaceEngine: f.open }))
vi.mock("./workspaceSyncAccess", () => ({ workspaceSyncAccess: f.access }))
vi.mock("../../runtime/workspaceEngineCheckpoint", () => ({ loadWorkspaceEngineDocument: vi.fn(async () => null) }))
vi.mock("../../runtime/workspaceDocumentWorkerClient", () => ({ readStoredWorkspaceMirrorAttachments: f.attachments }))
vi.mock("./privateReplicaOperation", () => ({ withPrivateReplicaOperation: (_owner: string, _config: unknown, run: () => unknown) => run() }))

beforeEach(() => {
  vi.clearAllMocks()
  f.access.mockResolvedValue({ profile: { identity: { personId: "owner" } }, authority: { ownerPersonId: "owner" },
    ensureCurrent: vi.fn(async () => {}), run: (fn: () => unknown) => fn(), mirror: {}, rusty: {} })
  f.open.mockResolvedValue({ syncMirror: f.sync })
  f.attachments.mockResolvedValue({ replicable: [], unsupported: [] })
})

test("Given offline edits, when delivery retries, then both attempts use the engine and retain pending work", async () => {
  f.sync.mockResolvedValueOnce({ complete: false }).mockResolvedValueOnce({ complete: true })
  const { syncWorkspace } = await import("./workspaceSync")
  const config = { workspaceId: "board", writeToken: "write" }
  const app = { getCurrentProfile: () => ({ identity: { personId: "owner" }, device: { deviceId: "device" } }) }
  expect(await syncWorkspace(app as never, config as never, () => {}, { send: true })).toBe(false)
  expect(await syncWorkspace(app as never, config as never, () => {}, { send: true })).toBe(true)
  expect(f.sync).toHaveBeenCalledTimes(2)
  expect(f.sync).toHaveBeenCalledWith(true, [], expect.any(Function))
})

test("Given a pending workspace mirror, when polling and manual sync overlap, then reuse one pass and check the caller guard", async () => {
  const pending = Promise.withResolvers<{ complete: boolean; checked: boolean }>()
  f.sync.mockReturnValueOnce(pending.promise)
  const { syncWorkspace } = await import("./workspaceSync")
  const config = { workspaceId: "same-board", writeToken: "write" }
  const app = { getCurrentProfile: () => ({ identity: { personId: "owner" }, device: { deviceId: "device" } }) }
  const guard = vi.fn()
  const left = syncWorkspace(app as never, config as never, guard, { send: true })
  const right = syncWorkspace(app as never, config as never, guard, { send: true })
  await vi.waitFor(() => expect(f.sync).toHaveBeenCalledOnce())
  pending.resolve({ complete: true, checked: true })
  await expect(Promise.all([left, right])).resolves.toEqual([true, true])
  expect(f.access).toHaveBeenCalledOnce()
  expect(guard).toHaveBeenCalled()
})
