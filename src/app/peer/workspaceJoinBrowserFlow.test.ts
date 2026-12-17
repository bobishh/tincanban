import { afterEach, expect, it, vi } from "vitest"
import { connectWorkspaceJoin, type WorkspaceJoinBrowserContext } from "./workspaceJoinBrowserFlow"
import { createDeviceSyncState } from "./deviceSyncState"
import { SigningAuthorityChangedError } from "../../domain/signingContext"
import type { SyncNode } from "./transport"

const scenario = vi.hoisted(() => ({ routes: vi.fn(), handle: vi.fn(), startPersistent: vi.fn(), open: vi.fn(), refresh: vi.fn(), succession: vi.fn() }))
vi.mock("./workspaceInvitationRoutes", () => ({ createInvitationRoutes: scenario.routes, refreshWorkspacePeerHandshake: scenario.refresh }))
vi.mock("./persistentNode", () => ({ startPersistentNode: scenario.startPersistent }))
vi.mock("../../iroh", () => ({ WasmWorkspaceJoinHandshake: class {}, meshIngressBudgetProfile: () => ({}) }))
vi.mock("@meta-uber/mesh-runtime", () => ({ BrowserWorkspaceJoinGuest: class { handle = scenario.handle } }))
vi.mock("@meta-uber/mesh-transport", () => ({ meshNetworkConnection: (value: unknown) => value, meshNetworkIO: (value: unknown) => value }))

vi.mock("../../runtime/browserWorkspaceEngine", () => ({ openBrowserWorkspaceEngine: scenario.open }))
vi.mock("./workspaceInvitationInstall", () => ({ prepareWorkspaceInvitation: async () => ({ install: async () => {} }) }))
vi.mock("./workspaceInvitationPayload", () => ({ createInvitationPayload: () => ({}) }))
vi.mock("./workspacePeerListener", () => ({ startWorkspacePeerListener: async () => ({ done: Promise.resolve() }) }))
vi.mock("./peerStore", () => ({ peerStore: { getWorkspaceCredential: async () => null } }))
vi.mock("./workspaceOwnershipCommit", () => ({ commitWorkspaceSuccession: scenario.succession }))
vi.mock("../../statePersistence", () => ({ reconcile: vi.fn(async () => {}) }))
vi.mock("../../storage", () => ({ defaultStorage: {
  restoreWorkspaceCopy: async () => {}, readAdmittedEditorState: async () => ({ current: true }),
  updatePersonalRootForIdentity: async () => {},
} }))

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals() })

function fixture() {
  vi.stubGlobal("window", new EventTarget())
  vi.stubGlobal("navigator", { onLine: true })
  const close = vi.fn(async () => {})
  const stream = { closeSend: async () => {} }
  const openStream = vi.fn(async () => stream)
  const connection = { remoteEndpointId: "host", openStream, close: vi.fn(async () => {}) }
  const node = { endpointId: "guest", close, dial: async () => connection } as unknown as SyncNode
  scenario.startPersistent.mockResolvedValue(node)
  const replacement = { ...node, endpointId: "replacement" }
  let currentNode: SyncNode | undefined, run = 1
  const context: WorkspaceJoinBrowserContext = {
    state: createDeviceSyncState(), workspaceStore: {} as never,
    transport: { start: async () => node },
    getProfile: async () => ({ identity: { personId: "guest", displayName: "Guest" } } as never),
    currentRun: () => run, waitToReconnect: async () => {}, setNode: value => { currentNode = value },
    getNode: () => currentNode, setLiveSession: () => {}, clearPairingLocation: () => {},
  }
  const cancel = async (replace: boolean) => { run++; currentNode = replace ? replacement : undefined; await close() }
  const invite = { issuerPersonId: "owner", issuerEndpoint: "host", workspaces: [{ id: "board" }], secret: new Uint8Array(32) } as never
  return { context, invite, cancel, close, openStream, getNode: () => currentNode, replacement }
}

it.each(["advertisement", "request", "replacement"])("does not close a transferred node when the %s join stage is cancelled", async phase => {
  const f = fixture()
  scenario.routes.mockImplementation(async () => { if (phase === "advertisement") await f.cancel(false); return [] })
  scenario.handle.mockImplementation(async () => { if (phase !== "advertisement") await f.cancel(phase === "replacement") })
  await expect(connectWorkspaceJoin(f.context, 1, f.invite)).rejects.toThrow(/cancelled/)
  expect(f.close).toHaveBeenCalledOnce()
  if (phase === "replacement") expect(f.getNode()).toBe(f.replacement)
})

it.each([false, true])("retries signing authority refresh only while the join remains current (cancelled: %s)", async cancelled => {
  const f = fixture()
  scenario.routes.mockImplementationOnce(async () => {
    if (cancelled) await f.cancel(false)
    throw new SigningAuthorityChangedError()
  }).mockResolvedValue([])
  scenario.handle.mockResolvedValue(undefined)
  if (cancelled) await expect(connectWorkspaceJoin(f.context, 1, f.invite)).rejects.toThrow(/cancelled/)
  else await connectWorkspaceJoin(f.context, 1, f.invite)
  expect(scenario.routes).toHaveBeenCalledTimes(cancelled ? 1 : 2)
  expect(f.openStream).toHaveBeenCalledTimes(cancelled ? 0 : 1)
  expect(scenario.startPersistent).toHaveBeenCalledWith(f.context.transport)
})

it("Given a newly joined guest, when succession arrives before reload, then commit it on the joined replica and refresh its handshake", async () => {
  const { context, invite } = fixture()
  context.workspaceStore.activate = vi.fn()
  const runtime = { dispatch: vi.fn(), pullPeer: vi.fn(), start: vi.fn(), successionProposal: async () => null }
  scenario.open.mockResolvedValue(runtime)
  scenario.routes.mockResolvedValue([{ advertisement: { payload: { workspaceId: "board" } } }])
  const payload = { grants: [{ payload: { workspaceId: "board", personId: "guest" } }],
    meshWorkspaces: [{ workspaceId: "board", ownerPersonId: "owner", peers: [{ advertisement: { payload: { endpoint: "host" } } }] }] }
  scenario.handle.mockImplementation(async (_stream, _connection, _request, accept) =>
    accept(new TextEncoder().encode(JSON.stringify(payload))))
  await connectWorkspaceJoin(context, 1, invite)
  const { onPeerSuccession } = scenario.open.mock.calls[0]![0]
  const proposal = { claim: { signature: "verified" } }, ensureCurrent = vi.fn()
  await onPeerSuccession("successor", proposal, ensureCurrent)
  expect(scenario.succession).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "board", source: "successor", proposal, runtime, ensureCurrent }))
  expect(scenario.refresh).toHaveBeenCalledWith(runtime, "board", "guest", expect.anything(), expect.any(Function))
  expect(context.state.ownershipRevision.value).toBe(1)
})

it("Given a local succession commit, when the former owner is offline, then refresh this board before delivery", async () => {
  const { workspacePeerSession } = await import("./workspacePeerRuntime")
  const live = await import("./workspaceLiveOperations")
  const { context } = fixture()
  const state = context.state, runtime = {} as never
  state.meshSuccession.value = [{ workspaceId: "board" }, { workspaceId: "other" }] as never
  const actions = vi.spyOn(live, "workspaceLiveOperations")
  const { reconcile } = await import("../../statePersistence")
  try {
    workspacePeerSession({ node: await context.transport.start(), profile: await context.getProfile(), state, assertActive() {} },
      new Map([["board", runtime]]), { done: Promise.resolve(), async close() {} })
    await actions.mock.calls[0]![3]!("board", runtime)
    expect(scenario.refresh).toHaveBeenCalledOnce()
    expect(state.meshSuccession.value).toEqual([{ workspaceId: "other" }])
    expect(state.ownershipRevision.value).toBe(1)
    expect(reconcile).toHaveBeenCalledWith(expect.anything(), true, "board")
  } finally { actions.mockRestore() }
})
