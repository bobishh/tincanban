import { afterEach, beforeEach, expect, it, vi } from "vitest"

type Posted = { id?: number; type?: string; request?: { kind?: string; action?: string }; telemetryEnabled?: boolean }

const workers: FakeWorker[] = []

class FakeWorker {
  readonly name: string
  readonly requests: Posted[] = []
  onmessage?: (event: MessageEvent) => void
  onerror?: (event: ErrorEvent) => void
  onmessageerror?: () => void
  terminate = vi.fn()

  constructor(_url: URL, options?: WorkerOptions) {
    this.name = options?.name ?? ""
    workers.push(this)
  }

  postMessage(message: Posted) {
    if (message?.type === "telemetry-consent") return
    this.requests.push(structuredClone(message))
  }

  reply(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }
}

beforeEach(async () => {
  vi.resetModules()
  await import("../../workspaceWorkerHost")
  vi.useFakeTimers()
  workers.length = 0
  vi.stubGlobal("window", { addEventListener: vi.fn() })
  vi.stubGlobal("Worker", FakeWorker)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it("Given a workspace-engine evaluation stalls or fails fatally, When opening a board snapshot, Then the document worker stays isolated and resolves the board", async () => {
  const { evaluateWorkspaceInWorker } = await import("../../runtime/workspaceEngineWorkerClient")
  const { readWorkspaceEditorSnapshotInWorker } = await import("../../runtime/workspaceDocumentWorkerClient")

  const engineCall = evaluateWorkspaceInWorker("{}", "null", "checkpoint", '{"type":"dispatch","event":{"type":"tickMirror"}}', 1_000)
  const snapshotCall = readWorkspaceEditorSnapshotInWorker("board-1")

  expect(workers.map(entry => entry.name)).toEqual(["workspace-engine", "workspace-document"])
  const [engineWorker, docWorker] = workers
  expect(engineWorker!.requests).toHaveLength(1)
  expect(engineWorker!.requests[0]).toMatchObject({
    request: { kind: "workspace-engine", action: '{"type":"dispatch","event":{"type":"tickMirror"}}' },
  })
  expect(docWorker!.requests).toHaveLength(1)
  expect(docWorker!.requests[0]).toMatchObject({ request: { kind: "stored-editor-snapshot", workspaceId: "board-1" } })

  engineWorker!.reply({ id: engineWorker!.requests[0]!.id, error: "WASM trap", fatal: true })
  await expect(engineCall).rejects.toThrow("WASM trap")
  expect(engineWorker!.terminate).toHaveBeenCalledOnce()
  expect(docWorker!.terminate).not.toHaveBeenCalled()

  docWorker!.reply({ id: docWorker!.requests[0]!.id, result: null })
  await expect(snapshotCall).resolves.toBeNull()
})

it("Given an idle workspace-engine worker, When no engine work runs for 30 seconds, Then release the engine worker independently", async () => {
  const { evaluateWorkspaceInWorker } = await import("../../runtime/workspaceEngineWorkerClient")
  const pending = evaluateWorkspaceInWorker("{}", "null", undefined, '{"type":"inspect"}', 2_000)
  expect(workers).toHaveLength(1)
  const engineWorker = workers[0]!
  expect(engineWorker.name).toBe("workspace-engine")
  engineWorker.reply({ id: engineWorker.requests[0]!.id, result: '{"checkpoint":"next"}' })
  await expect(pending).resolves.toBe('{"checkpoint":"next"}')
  expect(engineWorker.terminate).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(30_000)
  expect(engineWorker.terminate).toHaveBeenCalledOnce()
})
