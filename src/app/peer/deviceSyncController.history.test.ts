import { expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"

it("Given two verified peer routes, when the first lacks an archive object, then read the same request from the next route", async () => {
  const requests: number[][] = []
  const connectArchive = vi.fn(async (endpoint: string) => ({ remoteEndpointId: endpoint,
    async openStream() { return { async send(bytes: Uint8Array) { requests.push(JSON.parse(new TextDecoder().decode(bytes)).archive) },
      async closeSend() {}, async read() { return endpoint === "peer-b" ? Uint8Array.of(9) : new Uint8Array() } } },
    async acceptStream() { throw new Error("Unexpected input") }, async close() {} }))
  const runtime = new BrowserWorkspaceRuntime({ workspace: "board", config: {}, initialSnapshot: {}, handshake: () => ({}),
    connect: async () => { throw new Error("Unexpected journal connection") }, connectArchive,
    storage: { async read() { return { revision: 1, bytes: "checkpoint" } }, async readRevision() { return 1 },
      async compareAndSet() { throw new Error("Archive reads must not write") } },
    blobs: { async putStream() {}, async readRange() { return undefined } },
    policy: { evaluateWorkspace: () => JSON.stringify({ transferAllowed: true, peerEndpoints: ["peer-a", "peer-b"] }) } })
  try {
    await expect(runtime.readPeerArchive(async (open, guard) => {
      const stream = await open(); await guard(); await stream.send(Uint8Array.of(4, 2)); const bytes = await stream.read(); return bytes.length ? bytes : undefined
    }, async () => {})).resolves.toEqual(Uint8Array.of(9))
    expect(connectArchive.mock.calls.map(([endpoint]) => endpoint)).toEqual(["peer-a", "peer-b"])
    expect(requests).toEqual([[4, 2], [4, 2]])
  } finally { runtime.stop() }
})

it("Given peer access is revoked during an archive read, when its guard rechecks, then withhold the object", async () => {
  let allowed = true, revision = 1
  const runtime = new BrowserWorkspaceRuntime({ workspace: "board", config: {}, initialSnapshot: {}, handshake: () => ({}),
    connect: async () => { throw new Error("Unexpected journal connection") },
    storage: { async read() { return { revision, bytes: "checkpoint" } }, async readRevision() { return revision },
      async compareAndSet() { throw new Error("Archive reads must not write") } },
    blobs: { async putStream() {}, async readRange() { return undefined } },
    policy: { evaluateWorkspace: () => JSON.stringify({ transferAllowed: allowed, peerEndpoints: ["peer-a"] }) } })
  try {
    await expect(runtime.readPeerArchive(async (_open, guard) => { allowed = false; revision++; await guard(); return Uint8Array.of(9) },
      async () => {})).rejects.toThrow(/fenced/i)
  } finally { runtime.stop() }
})

it("Given retained peer history, when requesting a signed baseline object, then enforce lineage and the object digest", async () => {
  const { requestPeerArchiveObject, servePeerArchiveObject } = await import("@meta-uber/mesh-workspace")
  const { sha256Base64Url, toBase64Url } = await import("../../domain/identity")
  const bytes = Uint8Array.of(9), objectId = await sha256Base64Url(bytes), baselineId = await sha256Base64Url(Uint8Array.of(1))
  const signed = toBase64Url(new TextEncoder().encode(JSON.stringify({ payload: { workspaceId: "board", baselineId } })))
  const read = vi.fn(async () => bytes)
  let response = new Uint8Array()
  const send = async (frame: Uint8Array) => {
    await servePeerArchiveObject("board", [{ signed } as never], frame, read, {
      async send(value) { response = Uint8Array.from(value) }, async closeSend() {},
    })
  }
  const open = async () => ({ send, async closeSend() {}, async read() { throw new Error("Unbounded read") },
    async readRaw(max?: number) { expect(max).toBe(256 * 1024 + 1); return response } })
  await expect(requestPeerArchiveObject(baselineId, objectId)(open)).resolves.toEqual(bytes)
  expect(read).toHaveBeenCalledExactlyOnceWith(baselineId, objectId)
  await expect(requestPeerArchiveObject(objectId, objectId)(open)).resolves.toBeUndefined()
  expect(read).toHaveBeenCalledOnce()
  await expect(requestPeerArchiveObject(baselineId, baselineId)(open)).rejects.toThrow(/integrity/i)
})
