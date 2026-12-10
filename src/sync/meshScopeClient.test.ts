import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ScopeRequest, ScopeResponse } from "./meshScopeProtocol"

class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage?: (event: MessageEvent<ScopeResponse>) => void
  onerror?: (event: { message: string; preventDefault(): void }) => void
  onmessageerror?: () => void
  requests: ScopeRequest[] = []
  terminate = vi.fn()
  constructor() { FakeWorker.instances.push(this) }
  postMessage(request: ScopeRequest): void {
    this.requests.push(request)
    if (request.kind === "create" || request.kind === "free" || request.kind === "call" && request.method === "preparePublish") {
      queueMicrotask(() => this.onmessage?.({ data: { id: request.id, result: undefined } } as MessageEvent<ScopeResponse>))
    }
  }
}

beforeEach(() => {
  vi.resetModules()
  FakeWorker.instances = []
  vi.stubGlobal("window", {})
  vi.stubGlobal("Worker", FakeWorker)
})
afterEach(() => { vi.unstubAllGlobals() })

describe("background scope failure boundary", () => {
  it("Given proof export stops, when retried, then it sends the same history through a fresh worker", async () => {
    const { exportBackgroundWorkspaceProofs } = await import("./meshScopeClient")
    const document = Uint8Array.of(1, 2, 3)
    const authorization = { authority: {}, records: [] }
    const stopped = exportBackgroundWorkspaceProofs(document, authorization)
    const rejection = expect(stopped).rejects.toThrow("Mesh worker failed: stopped")
    const first = FakeWorker.instances[0]!
    expect(first.requests[0]).toMatchObject({ kind: "authorization-export", document, authorization })
    first.onerror?.({ message: "stopped", preventDefault() {} })
    await rejection

    const retried = exportBackgroundWorkspaceProofs(document, authorization)
    const next = FakeWorker.instances[1]!
    expect(next.requests[0]).toMatchObject({ kind: "authorization-export", document, authorization })
    const proof = { kind: "workspace-authorization-manifest" }
    next.onmessage?.({ data: { id: next.requests[0]!.id, result: proof } } as MessageEvent<ScopeResponse>)
    await expect(retried).resolves.toEqual(proof)
  })

  it("fails pending and old scopes after worker crash; new sessions get a fresh worker", async () => {
    const { createBackgroundMeshScope } = await import("./meshScopeClient")
    const runtime = createBackgroundMeshScope("workspace", "secret")
    await runtime.preparePublish(new Uint8Array(), undefined, undefined, undefined, undefined, true)
    const worker = FakeWorker.instances[0]
    const bytes = new Uint8Array([1, 2, 3])
    const pending = runtime.receiveFrame(bytes)
    const rejected = expect(pending).rejects.toThrow("Mesh worker failed: crash")
    await vi.waitFor(() => expect(worker.requests.some(request => request.kind === "call" && request.method === "receiveFrame")).toBe(true))
    worker.onerror?.({ message: "crash", preventDefault() {} })
    await rejected
    await expect(runtime.receiveFrame(bytes)).rejects.toThrow("Mesh worker failed: crash")
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(bytes.byteLength).toBe(3)
    const next = createBackgroundMeshScope("workspace", "secret")
    await next.preparePublish(new Uint8Array(), undefined, undefined, undefined, undefined, true)
    expect(FakeWorker.instances).toHaveLength(2)
    await next.free?.()
  })

  it("rejects startup failure and never retries compute on the main thread", async () => {
    const { createBackgroundMeshScope } = await import("./meshScopeClient")
    const runtime = createBackgroundMeshScope("workspace", "secret")
    const pending = runtime.preparePublish(new Uint8Array(), undefined, undefined, undefined, undefined, true)
    const rejected = expect(pending).rejects.toThrow("WASM unavailable")
    const worker = FakeWorker.instances[0]
    const create = worker.requests[0]
    worker.onmessage?.({ data: { id: create.id, error: "WASM unavailable", fatal: true } } as MessageEvent<ScopeResponse>)
    await rejected
    await expect(runtime.receiveFrame(new Uint8Array())).rejects.toThrow("WASM unavailable")
    expect(worker.requests).toHaveLength(1)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })
})
