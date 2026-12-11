import { expect, it, vi } from "vitest"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import { WorkspacePeerHost, type WorkspacePeerRoute } from "./workspacePeerHost"

vi.mock("./browserWorkspaceEngine", () => ({ openBrowserWorkspaceEngine: vi.fn() }))
vi.mock("../iroh", () => ({ meshIngressBudgetProfile: () => ({
  maxFrameBytes: () => 16_384, maxInFlightBytesPerConnection: () => 32_768,
  maxHeaderBytes: () => 4_096, maxConcurrentFramesPerConnection: () => 2,
  maxTransferDeadlineMs: () => 5_000,
}) }))

it("Given a journal is refreshing routes, when the same workspace is attached concurrently, then both callers complete", async () => {
  const firstRefresh = Promise.withResolvers<void>()
  const releaseRoutes = Promise.withResolvers<never[]>()
  const first = { start: vi.fn(), stop: vi.fn() }
  const second = { start: vi.fn(), stop: vi.fn() }
  type Runtime = NonNullable<Awaited<ReturnType<typeof openBrowserWorkspaceEngine>>>
  vi.mocked(openBrowserWorkspaceEngine)
    .mockResolvedValueOnce(first as unknown as Runtime)
    .mockResolvedValueOnce(second as unknown as Runtime)
  const host = new WorkspacePeerHost({ report: vi.fn() } as unknown as ConstructorParameters<typeof WorkspacePeerHost>[0])
  const route = {
    node: {},
    credential: { workspaceId: "board", ownerPersonId: "owner" },
    profile: { device: { deviceId: "local" } },
    ensureCurrent: () => {},
  } as unknown as WorkspacePeerRoute

  const opening = host.attach({ ...route, peers: () => { firstRefresh.resolve(); return releaseRoutes.promise } })
  await firstRefresh.promise
  const replacing = host.attach({ ...route, peers: async () => [] })
  // Give an unsequenced second attach a chance to replace the first copy.
  await new Promise<void>(resolve => setImmediate(resolve))
  releaseRoutes.resolve([])

  await expect(Promise.all([opening, replacing])).resolves.toEqual([undefined, undefined])
  expect(first.start).toHaveBeenCalledBefore(first.stop)
  expect(second.start).toHaveBeenCalledOnce()
  expect(host.has("board")).toBe(true)
})

it.each([
  { userAgent: "Chromium", transport: "browser" },
  { userAgent: "mesh-keeper/test", transport: "relay" },
])("Given a $userAgent journal peer, when opening its stream, then use the $transport dial", async ({ userAgent, transport }) => {
  const dial = vi.fn().mockRejectedValue(new Error("browser"))
  const dialRelay = vi.fn().mockRejectedValue(new Error("relay"))
  let connect!: Parameters<typeof openBrowserWorkspaceEngine>[0]["connect"]
  vi.mocked(openBrowserWorkspaceEngine).mockImplementation(async input => {
    connect = input.connect
    return undefined
  })
  const host = new WorkspacePeerHost({} as ConstructorParameters<typeof WorkspacePeerHost>[0])
  await host.attach({
    node: { dial, dialRelay },
    credential: { workspaceId: "board", ownerPersonId: "owner" },
    peers: async () => [{ endpoint: "peer", advertisement: { advertisement: { payload: { userAgent } } } }],
    ensureCurrent: () => {},
  } as unknown as WorkspacePeerRoute)

  const connection = await connect!("peer")
  await expect(connection.openStream()).rejects.toThrow(transport)
  expect(dial.mock.calls).toEqual(transport === "browser" ? [["peer"]] : [])
  expect(dialRelay.mock.calls).toEqual(transport === "relay" ? [["peer"]] : [])
})

it("Given a signed browser route, when the journal opens a stream, then use the mesh dial policy for that route", async () => {
  const peer = { endpoint: "peer", advertisement: { advertisement: { payload: { userAgent: "Chromium" } } } }
  const dial = vi.fn().mockRejectedValue(new Error("bare transport dial"))
  const dialBrowserPeer = vi.fn().mockRejectedValue(new Error("managed dial"))
  let connect!: Parameters<typeof openBrowserWorkspaceEngine>[0]["connect"]
  vi.mocked(openBrowserWorkspaceEngine).mockImplementation(async input => {
    connect = input.connect
    return undefined
  })
  const host = new WorkspacePeerHost({} as ConstructorParameters<typeof WorkspacePeerHost>[0])
  await host.attach({
    node: { dial }, credential: { workspaceId: "board", ownerPersonId: "owner" },
    peers: async () => [peer], dialBrowserPeer, ensureCurrent: () => {},
  } as unknown as WorkspacePeerRoute)

  const connection = await connect("peer")
  await expect(connection.openStream()).rejects.toThrow("managed dial")
  expect(dialBrowserPeer).toHaveBeenCalledWith(peer)
  expect(dial).not.toHaveBeenCalled()
})

it("Given a WebRTC journal stream, when its acknowledgement read loses the connection, then record a network failure for that route", async () => {
  const peer = { endpoint: "peer", advertisement: { advertisement: { payload: { userAgent: "Chromium" } } } }
  const raw = {
    transport: "webrtc", remoteEndpointId: "peer",
    openStream: async () => ({ read: async () => { throw new Error("connection lost") } }),
    close: vi.fn(async () => {}),
  }
  const recordBrowserPeerFailure = vi.fn()
  let connect!: Parameters<typeof openBrowserWorkspaceEngine>[0]["connect"]
  vi.mocked(openBrowserWorkspaceEngine).mockImplementation(async input => {
    connect = input.connect
    return undefined
  })
  const host = new WorkspacePeerHost({} as ConstructorParameters<typeof WorkspacePeerHost>[0])
  await host.attach({
    node: { dial: async () => raw }, credential: { workspaceId: "board", ownerPersonId: "owner" },
    peers: async () => [peer], recordBrowserPeerFailure, ensureCurrent: () => {},
  } as unknown as WorkspacePeerRoute)

  const stream = await (await connect("peer")).openStream()
  await expect(stream.readRaw!(4096)).rejects.toThrow("connection lost")
  expect(recordBrowserPeerFailure).toHaveBeenCalledExactlyOnceWith(peer)
  expect(raw.close).toHaveBeenCalledOnce()
})
