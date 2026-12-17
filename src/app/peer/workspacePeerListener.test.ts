import type * as MeshWorkspaceModule from "@meta-uber/mesh-workspace"
import { expect, it, vi } from "vitest"
import { startWorkspacePeerListener } from "./workspacePeerListener"

const routed = vi.hoisted(() => vi.fn())
vi.mock("@meta-uber/mesh-workspace", async importOriginal => ({
  ...await importOriginal<typeof MeshWorkspaceModule>(),
  BrowserWorkspaceRuntime: { receiveRoutedPeer: routed },
  readWorkspacePeerOrPairing: vi.fn(async () => ({ workspacePeer: true, stream: {}, frame: new Uint8Array() })),
}))
vi.mock("@meta-uber/mesh-transport", () => ({ meshNetworkIO: async (connection: unknown) => connection,
  meshNetworkConnection: (connection: unknown) => connection }))
vi.mock("../../iroh", () => ({ meshIngressBudgetProfile: () => ({}) }))
vi.mock("./workspacePeerAuthorityFence", () => ({ assertPeerAuthorityCurrent: vi.fn(async () => {}) }))

it("routes an authenticated connection to the registered workspace runtime and rejects an unknown workspace", async () => {
  const runtime = { workspace: "board" }
  let accept!: (value: unknown) => void
  const acceptor = { accept: vi.fn(() => new Promise(resolve => { accept = resolve })), close: vi.fn(async () => { accept(undefined) }) }
  const connection = { remoteEndpointId: "peer", close: vi.fn(async () => {}) }
  const node = { accept: async () => acceptor }
  const seen: unknown[] = []
  routed.mockImplementationOnce(async (_connection, lookup) => {
    seen.push(await lookup("board"), await lookup("other"))
  }).mockRejectedValue(new Error("closed"))
  const listener = await startWorkspacePeerListener(node as never, new Map([["board", runtime]]) as never, () => {})
  accept(connection)
  await vi.waitFor(() => expect(seen).toEqual([runtime, undefined]))
  await listener.close()
})

it("Given blocked persistence on one connection, when another peer arrives, then route it before the first commit finishes", async () => {
  const blocked = Promise.withResolvers<void>()
  const received: string[] = []
  const connections = ["first", "second"].map(remoteEndpointId => ({ remoteEndpointId, close: async () => {} }))
  routed.mockReset().mockImplementation(async ({ remoteEndpointId }: { remoteEndpointId: string }) => {
    received.push(remoteEndpointId)
    if (remoteEndpointId === "first") await blocked.promise
    throw new Error("closed")
  })
  const node = { accept: async () => ({ accept: async () => connections.shift(), close: async () => {} }) }
  const listener = await startWorkspacePeerListener(node as never, new Map(), () => {})
  try {
    await vi.waitFor(() => expect(received).toEqual(["first", "second"]))
  } finally {
    blocked.resolve()
    await listener.close()
  }
})
