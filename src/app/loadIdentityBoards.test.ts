import * as Automerge from "@automerge/automerge/slim"
import { readFile } from "node:fs/promises"
import { createWorkspaceDoc } from "../domain/seeds"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
const f = vi.hoisted(() => ({ identityPull: vi.fn(), workspacePull: vi.fn(), roots: vi.fn(),
  identityConfigs: vi.fn(), workspaceConfigs: vi.fn(), refreshCatalog: vi.fn(), signIn: vi.fn(), credential: vi.fn() }))
vi.mock("../sync/identityReplicaStore", () => ({ createIdentityReplica: () => ({ pull: f.identityPull }) }))
vi.mock("../sync/workspaceMirrorReplica", () => ({ createWorkspaceMirrorReplica: vi.fn(() => ({ pull: f.workspacePull })) }))
vi.mock("../sync/privateReplicaRepository", () => ({ getIdentityReplicaConfigurations: f.identityConfigs, getReplicaConfigurations: f.workspaceConfigs }))
vi.mock("../sync/peerStore", () => ({ peerStore: { getWorkspaceCredential: f.credential } }))
vi.mock("../storage", () => ({ defaultStorage: { loadPersonalRoot: f.roots } }))
vi.mock("../statePersistence", () => ({ refreshAvailableWorkspaces: f.refreshCatalog }))
vi.mock("./connectAdoptedIdentityBoards", () => ({ connectAdoptedIdentityBoards: vi.fn() }))
vi.mock("../domain/identity", () => ({ isCurrentIdentityProfile: () => true }))
vi.mock("./identityBrowserSignIn", () => ({ recordIdentityBrowserSignIn: f.signIn }))
import { loadIdentityBoards, type IdentityWorkspaceRecovery } from "./loadIdentityBoards"
import { createWorkspaceMirrorReplica } from "../sync/workspaceMirrorReplica"
import { createSyncActions } from "../stateSyncActions"
import type { WorkspaceStorage } from "../storage"
import { summarizeWorkspaceDocument, type WorkspaceDocumentSummary } from "../sync/workspaceDocumentSummary"
import { isEmptyDefaultBoard } from "../domain/localBoardOwnership"

beforeEach(() => {
  vi.clearAllMocks()
  f.identityConfigs.mockResolvedValue([{ purpose: "identity", personId: "bo", origin: "https://rusty.example", scopeId: "catalog" }])
  f.workspaceConfigs.mockResolvedValue([{ workspaceId: "job-search", origin: "https://rusty.example", scopeId: "board" }])
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: { "job-search": { workspaceId: "job-search", forgotten: false } } })
  f.identityPull.mockReset().mockResolvedValue(true)
  f.workspacePull.mockReset().mockResolvedValue(true)
  f.credential.mockReset().mockResolvedValue(null)
})
function app() {
  return { getCurrentProfile: () => ({ identity: { personId: "bo" } }), refreshIdentity: vi.fn(),
    workspaceSelectionVersion: { value: 0 },
    workspaceSelectionPending: { value: false },
    captureWorkspaceSelection() {
      const workspaceId = this.activeWorkspace.id, version = this.workspaceSelectionVersion.value
      const pending = this.workspaceSelectionPending.value
      return { isCurrent: () => !pending && this.workspaceSelectionVersion.value === version && this.activeWorkspace.id === workspaceId }
    },
    activeWorkspace: { id: "guest-default" }, availableWorkspaces: { value: [{ id: "job-search" }] },
    readWorkspaceDoc: vi.fn(async (id: string) => ({ id, entities: { board: { id: `board-${id}`, kind: "board" } } })),
    async readWorkspaceSummary(id: string, options?: { classifyDefault?: boolean }): Promise<WorkspaceDocumentSummary> {
      const doc = await this.readWorkspaceDoc(id) as unknown as WorkspaceDocumentV2
      return { ...summarizeWorkspaceDocument(doc, []), emptyDefault: options?.classifyDefault ? isEmptyDefaultBoard(doc) : undefined }
    },
    switchWorkspace: vi.fn(), createWorkspaceAsync: vi.fn(), getActiveDoc: () => null }
}
it("Given a previously received catalog and all board copies retained locally, when resuming sign-in, then open the local board without network recovery", async () => {
  const state = app(), recover = vi.fn(async () => {})
  const readSummary = vi.spyOn(state, "readWorkspaceSummary")
  await loadIdentityBoards(state as never, "/", recover, { catalogLoaded: true })
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  expect(f.identityPull).not.toHaveBeenCalled()
  expect(f.workspacePull).not.toHaveBeenCalled()
  expect(recover).not.toHaveBeenCalled()
  expect(readSummary).toHaveBeenCalledWith("job-search", { classifyDefault: true })
  expect(readSummary).toHaveBeenCalledWith("job-search")
})

it("Given a retained board and a stalled catalog request, when resuming sign-in, then select the local board before that request completes", async () => {
  const state = app()
  let release!: () => void
  f.identityPull.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
  const loading = loadIdentityBoards(state as never)
  await vi.waitFor(() => expect(f.identityPull).toHaveBeenCalled())
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  release()
  await loading
})

it("Given a saved board reference and a stalled identity catalog, when an authorized peer restores the board, then open it while Rusty is still waiting", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.workspaceConfigs.mockResolvedValue([])
  const catalog = Promise.withResolvers<boolean>()
  f.identityPull.mockReturnValueOnce(catalog.promise)
  const recover = vi.fn<IdentityWorkspaceRecovery>(async (ids, options) => {
    expect(ids).toEqual(["job-search"])
    state.availableWorkspaces.value = [{ id: "job-search" }]
    await options?.received?.()
  })

  const loading = loadIdentityBoards(state as never, "/", recover)
  try {
    await vi.waitFor(() => {
      expect(f.identityPull).toHaveBeenCalledOnce()
      expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
    }, { timeout: 350 })
    expect(recover).toHaveBeenCalledOnce()
  } finally { catalog.resolve(true); await loading }
  expect(recover).toHaveBeenCalledOnce()
})

it("Given creation is pending during sign-in loading, when its selection intent changes before the board becomes active, then do not create or select a background default", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {} })
  f.identityPull.mockImplementationOnce(async () => { state.workspaceSelectionVersion.value++; return true })
  await loadIdentityBoards(state as never)
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  expect(state.switchWorkspace).not.toHaveBeenCalled()
})
it("Given board creation already runs when sign-in loading starts, when the empty catalog finishes loading, then preserve the pending user selection", async () => {
  const state = app()
  state.workspaceSelectionPending.value = true
  state.availableWorkspaces.value = []
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {} })
  await loadIdentityBoards(state as never)
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  expect(state.switchWorkspace).not.toHaveBeenCalled()
})
it("Given a shared copy has no saved membership, when loading board data, then wait for its own signed route before pulling", async () => {
  const state = app()
  f.workspaceConfigs.mockResolvedValue([{ workspaceId: "job-search", boardAccess: {} }])
  const membership = Promise.withResolvers<void>()
  const recover = vi.fn<IdentityWorkspaceRecovery>(async (_ids, options) => {
    await membership.promise
    options?.routesChecked?.("job-search")
  })
  const loading = loadIdentityBoards(state as never, "/", recover)
  try {
    await vi.waitFor(() => expect(f.credential).toHaveBeenCalledWith("job-search"))
    expect(f.workspacePull).not.toHaveBeenCalled()
  } finally { membership.resolve(); await loading }
  expect(f.workspacePull).toHaveBeenCalledOnce()
})
it("Given an owned catalog on Rusty and only the guest default active, when sign-in loads boards, then activate the existing board after both pulls", async () => {
  const state = app()
  await loadIdentityBoards(state as never)
  expect(f.identityPull).toHaveBeenCalledOnce()
  expect(f.workspacePull).toHaveBeenCalledOnce()
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
})
it("Given catalog lookup fails, when sign-in loads boards, then keep the retained board available without creating another Untitled", async () => {
  const state = app()
  f.identityPull.mockRejectedValueOnce(new Error("Rusty is unreachable"))
  await expect(loadIdentityBoards(state as never)).rejects.toThrow("Rusty is unreachable")
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
})

it("Given Rusty knows one shared editor board and its peers are absent, when a cold device retries catalog delivery, then open that board through the saved editor scope", async () => {
  const state = app()
  const board = Automerge.from(createWorkspaceDoc("shared", "Shared board", "original-owner", "blank"))
  const scope = { workspaceId: "shared", origin: "https://rusty.example", scopeId: "shared-scope",
    boardAccess: { mode: "write", authorization: { payload: { workspaceGrant: { payload: { role: "editor" } } } } } }
  state.availableWorkspaces.value = []
  state.readWorkspaceDoc.mockRejectedValue(new Error("No local copy"))
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {} })
  f.workspaceConfigs.mockResolvedValue([])
  f.identityPull.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
    f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
      shared: { workspaceId: "shared", forgotten: false },
    } })
    f.workspaceConfigs.mockResolvedValue([scope])
    return true
  })
  f.workspacePull.mockImplementationOnce(async () => {
    state.availableWorkspaces.value = [{ id: "shared" }]
    state.readWorkspaceDoc.mockResolvedValue(board as never)
    return true
  })
  const recoverOfflinePeers = vi.fn(async () => {})
  try {
    await expect(loadIdentityBoards(state as never, "/", recoverOfflinePeers)).rejects.toThrow("board catalog is still loading")
    expect(state.switchWorkspace).not.toHaveBeenCalled()
    expect(f.workspacePull).not.toHaveBeenCalled()
    await loadIdentityBoards(state as never, "/", recoverOfflinePeers)
    expect(createWorkspaceMirrorReplica).toHaveBeenCalledExactlyOnceWith(state, scope, expect.any(Function))
    expect(state.switchWorkspace).toHaveBeenCalledWith("shared")
    expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
    expect(recoverOfflinePeers).toHaveBeenLastCalledWith(["shared"], expect.any(Object))
  } finally { Automerge.free(board) }
})

it("Given a slow catalog pull, when the user opens a new board during loading, then the completed pull preserves that newer selection", async () => {
  const state = app()
  state.availableWorkspaces.value = [{ id: "job-search" }]
  f.identityPull.mockImplementationOnce(async () => { state.switchWorkspace.mockClear(); state.activeWorkspace.id = "user-selected"; return true })
  await loadIdentityBoards(state as never, "/boards/board-job-search")
  expect(state.switchWorkspace).not.toHaveBeenCalled()
})

it("Given two available boards and a deep link to the inactive one, when sign-in loads boards, then activate that exact board", async () => {
  const state = app()
  state.activeWorkspace.id = "workspace-a"
  state.availableWorkspaces.value = [{ id: "workspace-a" }, { id: "workspace-b" }]
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
    "workspace-a": { workspaceId: "workspace-a", forgotten: false },
    "workspace-b": { workspaceId: "workspace-b", forgotten: false },
  } })
  f.workspaceConfigs.mockResolvedValue([
    { workspaceId: "workspace-a", origin: "https://rusty.example", scopeId: "board-a" },
    { workspaceId: "workspace-b", origin: "https://rusty.example", scopeId: "board-b" },
  ])

  await loadIdentityBoards(state as never, "/boards/board-workspace-b/card?filter=open#item-7")

  expect(state.switchWorkspace).toHaveBeenCalledWith("workspace-b")
  expect(f.workspacePull).toHaveBeenCalledTimes(2)
})

it("Given an old route for a board absent from the approved catalog, when sign-in loads boards, then keep the available board", async () => {
  const state = app()
  state.activeWorkspace.id = "workspace-a"
  state.availableWorkspaces.value = [{ id: "workspace-a" }]

  await loadIdentityBoards(state as never, "/boards/guest-private-board")

  expect(state.switchWorkspace).not.toHaveBeenCalled()
})


beforeAll(async () => {
  await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"))
})

it("Given an untouched default active after an interrupted login and an existing saved board, when sign-in resumes at the default route, then open the saved board without deleting either document", async () => {
  const state = app()
  const empty = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("guest-default", "Untitled", "bo", "blank"))
  const saved = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("job-search", "Saved board", "bo", "blank"))
  const defaultBoard = Object.values(empty.entities).find(entity => entity.kind === "board")!
  state.availableWorkspaces.value = [{ id: "guest-default" }, { id: "job-search" }]
  state.readWorkspaceDoc.mockImplementation(async id => (id === "guest-default" ? empty : saved) as never)
  try {
    await loadIdentityBoards(state as never, `/boards/${defaultBoard.id}`)
    expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
    expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
    expect(Object.values(empty.entities).some(entity => entity.id === defaultBoard.id)).toBe(true)
  } finally { Automerge.free(empty); Automerge.free(saved) }
})

it("Given an edited Untitled active beside a saved board, when sign-in resumes, then retain that edited board", async () => {
  const state = app()
  const seed = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("guest-default", "Untitled", "bo", "blank"))
  const edited = Automerge.change(seed, draft => {
    Object.values(draft.entities).find(entity => entity.kind === "board")!.title = "Edited board"
  })
  const saved = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("job-search", "Saved board", "bo", "blank"))
  state.availableWorkspaces.value = [{ id: "guest-default" }, { id: "job-search" }]
  state.readWorkspaceDoc.mockImplementation(async id => (id === "guest-default" ? edited : saved) as never)
  try {
    await loadIdentityBoards(state as never)
    expect(state.switchWorkspace).not.toHaveBeenCalled()
  } finally { Automerge.free(edited); Automerge.free(saved) }
})

it("Given sign-in added only a member profile to the empty starter, when a saved board is restored, then select the saved board", async () => {
  const state = app()
  const seed = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("guest-default", "Untitled", "bo", "blank"))
  const empty = Automerge.change(seed, draft => {
    draft.entities["member-profile:bo"] = { id: "member-profile:bo", kind: "member_profile", personId: "bo",
      data: JSON.stringify({ avatarData: null, changedAt: "2026-10-26T11:00:00.000Z" }), title: "Member profile",
      placement: { parentId: null, rank: "0/1" }, archivedAt: null,
      createdAt: "2026-10-26T11:00:00.000Z", updatedAt: "2026-10-26T11:00:00.000Z" }
  })
  const saved = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("job-search", "Saved board", "bo", "blank"))
  state.availableWorkspaces.value = [{ id: "guest-default" }, { id: "job-search" }]
  state.readWorkspaceDoc.mockImplementation(async id => (id === "guest-default" ? empty : saved) as never)
  try {
    await loadIdentityBoards(state as never)
    expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
    expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  } finally { Automerge.free(empty); Automerge.free(saved) }
})

it("Given the catalog knows an owner board and its Rusty copy is unavailable, when an approved peer supplies its history, then complete board loading through that peer", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.workspacePull.mockRejectedValueOnce(new Error("Rusty board unavailable"))
  state.readWorkspaceDoc.mockImplementation(async id => {
    if (!state.availableWorkspaces.value.some(workspace => workspace.id === id)) throw new Error("Board not retained")
    return { id, entities: { board: { id: `board-${id}`, kind: "board" } } }
  })
  const recover = vi.fn(async (ids: string[], options?: { routesOnly?: boolean }) => {
    expect(ids).toEqual(["job-search"])
    if (options?.routesOnly) return
    state.availableWorkspaces.value = [{ id: "job-search" }]
  })
  await loadIdentityBoards(state as never, "/", recover)
  expect(recover).toHaveBeenCalledOnce()
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
})

it("Given one saved board loads and another peer stays offline, when recovery remains pending, then select the loaded board and retain the retry for the missing board", async () => {
  const state = app()
  state.availableWorkspaces.value = [{ id: "job-search" }]
  f.workspaceConfigs.mockResolvedValue([])
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
    "job-search": { workspaceId: "job-search", forgotten: false }, missing: { workspaceId: "missing", forgotten: false },
  } })
  state.readWorkspaceDoc.mockImplementation(async id => {
    if (id === "missing") throw new Error("Peer offline")
    return { id, entities: { board: { id: `board-${id}`, kind: "board" } } }
  })
  await expect(loadIdentityBoards(state as never, "/", async () => {})).rejects.toThrow(/waiting for an available peer/)
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  expect(f.signIn).toHaveBeenCalledWith("boards", "pending", expect.objectContaining({ errorCode: "boards_pending" }))
  expect(f.signIn).not.toHaveBeenCalledWith("boards", "failed", expect.anything())
})


it.each([false, true])("Given inactive native board documents and a pending peer %s, when catalog loading inspects routes and missing copies, then release every owned document without losing the selected board", async pendingPeer => {
  const state = app(), actions = createSyncActions()
  const allocated: Automerge.Doc<WorkspaceDocumentV2>[] = []
  const storage = { loadWorkspaceDoc: async (id: string) => {
    if (id !== "job-search") return null
    const doc = Automerge.from(createWorkspaceDoc(id, "Saved board", "bo", "blank"))
    allocated.push(doc)
    return { doc }
  } } as WorkspaceStorage
  state.readWorkspaceSummary = (id, options) => actions.readWorkspaceSummary(id, { ...options, storage })
  if (pendingPeer) f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
    "job-search": { workspaceId: "job-search", forgotten: false }, missing: { workspaceId: "missing", forgotten: false },
  } })
  const live = () => allocated.filter(doc => {
    try { Automerge.getHeads(doc); return true } catch { return false }
  })
  try {
    const loading = loadIdentityBoards(state as never, "/", async () => {})
    if (pendingPeer) await expect(loading).rejects.toThrow(/waiting for an available peer/)
    else await loading
    expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
    expect(allocated.length).toBeGreaterThan(0)
    expect(live()).toHaveLength(0)
  } finally { for (const doc of live()) Automerge.free(doc) }
})

it("Given a retained shared-board reference and peer address while Rusty catalog is offline, when loading after sign-in, then recover the known board through P2P and keep catalog refresh retryable", async () => {
  const state = app()
  const read = state.readWorkspaceDoc.getMockImplementation()!
  state.readWorkspaceDoc.mockRejectedValue(new Error("No local copy"))
  f.identityPull.mockRejectedValue(new Error("Rusty catalog offline"))
  const recover = vi.fn(async (_ids: string[], options?: { routesOnly?: boolean }) => {
    if (!options?.routesOnly) state.readWorkspaceDoc.mockImplementation(read)
  })
  await expect(loadIdentityBoards(state as never, "/", recover)).rejects.toThrow("Rusty catalog offline")
  expect(recover).toHaveBeenLastCalledWith(["job-search"], expect.any(Object))
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
  expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
})

it("Given an unavailable catalog and only the untouched starter retained, when peer recovery cannot supply known boards, then do not report that starter as a restored selection", async () => {
  const state = app()
  const empty = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc("guest-default", "Untitled", "bo", "blank"))
  state.availableWorkspaces.value = [{ id: "guest-default" }]
  state.readWorkspaceDoc.mockImplementation(async id => {
    if (id !== "guest-default") throw new Error("No local copy")
    return empty as never
  })
  f.identityPull.mockRejectedValue(new Error("Rusty catalog offline"))
  try {
    await expect(loadIdentityBoards(state as never, "/", async () => {})).rejects.toThrow(/waiting for an available peer/)
    expect(f.signIn.mock.calls.filter(([phase]) => phase === "selection")).toEqual([])
    expect(state.switchWorkspace).not.toHaveBeenCalled()
    expect(state.createWorkspaceAsync).not.toHaveBeenCalled()
  } finally { Automerge.free(empty) }
})

it("Given the last board arrives from Rusty while P2P recovery is pending, when its pull completes, then sign-in finishes without waiting for the peer", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  const read = state.readWorkspaceDoc.getMockImplementation()!
  state.readWorkspaceDoc.mockImplementation(async id => {
    if (!state.availableWorkspaces.value.some(workspace => workspace.id === id)) throw new Error("Board not retained")
    return read(id)
  })
  f.workspacePull.mockImplementationOnce(async () => { state.availableWorkspaces.value = [{ id: "job-search" }]; return true })
  let release!: () => void
  const recover = vi.fn(async (_ids: string[], options?: { routesOnly?: boolean }) => {
    if (!options?.routesOnly) await new Promise<void>(resolve => { release = resolve })
  })
  const loading = loadIdentityBoards(state as never, "/", recover)
  try {
    await vi.waitFor(() => expect(state.switchWorkspace).toHaveBeenCalledWith("job-search"))
    expect(recover).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(f.signIn).toHaveBeenCalledWith("boards", "completed", expect.anything()), { timeout: 350 })
  } finally { release(); await loading }
})

it("Given independent saved boards, when the first copy stalls, then open the next board as soon as its own copy is available", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
    slow: { workspaceId: "slow", forgotten: false },
    "job-search": { workspaceId: "job-search", forgotten: false },
  } })
  f.workspaceConfigs.mockResolvedValue([{ workspaceId: "slow" }, { workspaceId: "job-search" }])
  let finish!: (success: boolean) => void
  f.workspacePull.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
    .mockImplementationOnce(async () => { state.availableWorkspaces.value = [{ id: "job-search" }]; return true })
  const loading = loadIdentityBoards(state as never)
  try {
    await vi.waitFor(() => expect(state.switchWorkspace).toHaveBeenCalledWith("job-search"), { timeout: 300 })
  } finally {
    finish(true)
    await loading
  }
})

it("Given peer startup fails, when Rusty holds the missing board, then open the admitted storage copy", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.workspacePull.mockImplementationOnce(async () => {
    state.availableWorkspaces.value = [{ id: "job-search" }]
    return true
  })
  const recover = vi.fn(async () => { throw new Error("Peer transport startup failed") })
  await loadIdentityBoards(state as never, "/", recover)
  expect(f.workspacePull).toHaveBeenCalledOnce()
  expect(state.switchWorkspace).toHaveBeenCalledWith("job-search")
})

it("Given a Rusty pull is stalled, when a peer restores another board, then open that board while the pull is outstanding", async () => {
  const state = app()
  state.availableWorkspaces.value = []
  f.roots.mockResolvedValue({ identity: { personId: "bo" }, workspaces: {
    slow: { workspaceId: "slow", forgotten: false },
    "job-search": { workspaceId: "job-search", forgotten: false },
  } })
  f.workspaceConfigs.mockResolvedValue([{ workspaceId: "slow" }])
  const storage = Promise.withResolvers<boolean>()
  f.workspacePull.mockReturnValueOnce(storage.promise)
  const recover: IdentityWorkspaceRecovery = async (_ids, options) => {
    if (options?.routesOnly) return
    state.availableWorkspaces.value = [{ id: "job-search" }]
  }
  const loading = loadIdentityBoards(state as never, "/", recover)
  try {
    await vi.waitFor(() => expect(state.switchWorkspace).toHaveBeenCalledWith("job-search"), { timeout: 300 })
    expect(f.workspacePull).toHaveBeenCalledOnce()
  } finally { storage.resolve(true); await loading }
})
