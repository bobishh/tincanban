import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { WorkspaceAdmissionInput, WorkspaceAdmissionResult } from "../product-replica/workspaceAdmission"
import type { WorkspaceAdmissionRequest, WorkspaceAdmissionResponse } from "./workspaceAdmissionWorkerContract"

const workers: FakeWorker[] = []
const onlineListeners: Array<() => void> = []
const { submitBasis } = vi.hoisted(() => ({ submitBasis: vi.fn() }))
vi.mock("./workspaceDocumentWorkerClient", () => ({ runBasisAdmissionInWorker: submitBasis }))
vi.mock("../stateContext", () => ({ stateRuntime: { currentProfile: { identity: { personId: "person", publicKey: "identity-key" },
  device: { deviceId: "device", publicKey: "device-key" }, certificate: { signature: "certificate" } } } }))
class FakeWorker {
  requests: WorkspaceAdmissionRequest[] = []
  onmessage?: (event: MessageEvent<WorkspaceAdmissionResponse>) => void
  onerror?: (event: ErrorEvent) => void
  onmessageerror?: () => void
  terminate = vi.fn()
  constructor() { workers.push(this) }
  postMessage(request: WorkspaceAdmissionRequest, transfer: Transferable[] = []) {
    this.requests.push(structuredClone(request, { transfer }))
  }
  ready() { this.onmessage?.({ data: { type: "ready" } } as MessageEvent<WorkspaceAdmissionResponse>) }
  reply(response: WorkspaceAdmissionResponse) { this.onmessage?.({ data: response } as MessageEvent<WorkspaceAdmissionResponse>) }
}
const result: WorkspaceAdmissionResult = { neededHashes: [], admittedHashes: [], verifiedAuthorizations: [],
  authorizationEvidence: [], quarantinedHashes: [], pendingHashes: [], decisions: [], authorizedDocument: new Uint8Array(), authorizedHeads: [] }
function input(): WorkspaceAdmissionInput {
  return { workspaceId: "test", remote: new Uint8Array([1]), knownAuthority: null,
    authorization: {} as WorkspaceAdmissionInput["authorization"], history: { kind: "admitted",
      base: { document: new Uint8Array(), heads: [], decisions: [], records: [], authorityIdentity: "" } }, now: Date.now() }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  workers.length = 0
  onlineListeners.length = 0
  submitBasis.mockReset()
  vi.stubGlobal("window", { addEventListener: vi.fn((type: string, listener: () => void) => {
    if (type === "online") onlineListeners.push(listener)
  }) })
  vi.stubGlobal("navigator", { onLine: true })
  vi.stubGlobal("Worker", FakeWorker)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it.each(["import", "append"] as const)("Given a board for %s, when sending it to the worker, then keep the caller's evidence bytes attached", async mode => {
  const client = await import("./workspaceAdmissionClient")
  const source = { ...input(), local: Uint8Array.of(2) }
  const checking = mode === "import" ? client.runWorkspaceInitialImport(source) : client.runWorkspaceAdmission(source)
  const worker = workers[0]!
  worker.ready()
  await vi.waitFor(() => expect(worker.requests).toHaveLength(1))
  expect(worker.requests[0]).toMatchObject({ input: { remote: Uint8Array.of(1), local: Uint8Array.of(2) } })
  expect(source.remote).toEqual(Uint8Array.of(1))
  expect(source.local).toEqual(Uint8Array.of(2))
  worker.reply({ id: worker.requests[0]!.id, result })
  await expect(checking).resolves.toEqual(result)
})

it("Given an archived board with a retained frontier, when checking its next change, then send only the frontier to the worker", async () => {
  const { runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const receivedBasis = { __wbg_ptr: 42 } as unknown as NonNullable<WorkspaceAdmissionInput["receivedBasis"]>
  const source = { ...input(), receivedBasis }
  const checking = runWorkspaceAdmission(source)
  const worker = workers[0]!
  worker.ready()
  await vi.waitFor(() => expect(worker.requests).toHaveLength(1))
  const request = worker.requests[0]!
  worker.reply({ id: request.id, result })
  expect(request.input).toMatchObject({ history: source.history })
  expect(request.input).not.toHaveProperty("receivedBasis")
  await expect(checking).resolves.toEqual(result)
})

it.each(["import", "append"] as const)("Given a verified compact basis for %s, then reopen that exact basis in the worker", async mode => {
  const { runWorkspaceAdmission, runWorkspaceInitialImport } = await import("./workspaceAdmissionClient")
  const basis = { envelope: () => ({ payload: { baselineId: "baseline", genesisHash: "genesis" } }),
  } as unknown as NonNullable<WorkspaceAdmissionInput["receivedBasis"]>
  const { workspaceId, remote, knownAuthority, authorization, now } = input()
  const source = { workspaceId, remote, knownAuthority, authorization, now }
  submitBasis.mockResolvedValue(result)
  const checking = mode === "import" ? runWorkspaceInitialImport({ ...source, receivedBasis: basis })
    : runWorkspaceAdmission({ ...source, history: { kind: "basis", basis } })
  await expect(checking).resolves.toEqual(result)
  expect(submitBasis).toHaveBeenCalledOnce()
  expect(submitBasis).toHaveBeenCalledWith(source, { baselineId: "baseline", genesisHash: "genesis", personId: "person" },
    mode === "import" ? "import" : "admission")
  expect(workers).toHaveLength(0)
})

it("Given verified history in a warm worker, When checking access, Then the same worker validates rights without another WASM instance", async () => {
  const client = await import("./workspaceAdmissionClient")
  const admission = client.runWorkspaceAdmission(input())
  workers[0]!.ready()
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(1))
  workers[0]!.reply({ id: workers[0]!.requests[0]!.id, result })
  await admission
  const access = client.runWorkspaceAccess({ snapshot: { workspaceId: "test", document: [] }, controlGraph: {} }, true)
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(2))
  expect(workers).toHaveLength(1)
  const request = workers[0]!.requests[1]!
  expect(request).toMatchObject({ kind: "access", diagnosticsEnabled: true })
  workers[0]!.reply({ id: request.id, role: "owner" })
  await expect(access).resolves.toBe("owner")
})

it("Given one check running and others waiting, When a board is opened, Then its check runs before queued background history", async () => {
  const client = await import("./workspaceAdmissionClient")
  let selected = "running"
  const stopPriority = client.prioritizeWorkspaceAdmission(() => selected)
  const running = client.runWorkspaceAdmission({ ...input(), workspaceId: "running" })
  const worker = workers[0]!
  worker.ready()
  await vi.waitFor(() => expect(worker.requests).toHaveLength(1))
  const background = client.runWorkspaceAdmission({ ...input(), workspaceId: "background" })
  const openBoard = client.runWorkspaceAccess({ snapshot: { workspaceId: "opened", document: [] }, controlGraph: {} })
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.requests).toHaveLength(1)
  selected = "opened"
  worker.reply({ id: worker.requests[0]!.id, result })
  await expect(running).resolves.toEqual(result)
  expect(worker.requests[1]).toMatchObject({ kind: "access", input: { snapshot: { workspaceId: "opened" } } })
  worker.reply({ id: worker.requests[1]!.id, role: "editor" })
  await expect(openBoard).resolves.toBe("editor")
  expect(worker.requests[2]).toMatchObject({ input: { workspaceId: "background" } })
  worker.reply({ id: worker.requests[2]!.id, result })
  await expect(background).resolves.toEqual(result)
  stopPriority()
})

it("rejects queued history and access checks after initialization failure and starts a fresh worker on retry", async () => {
  const { runWorkspaceAdmission, runWorkspaceAccess } = await import("./workspaceAdmissionClient")
  const first = runWorkspaceAdmission(input())
  const second = runWorkspaceAccess({ snapshot: { document: [] }, controlGraph: {} })
  const firstRejected = expect(first).rejects.toThrow("WASM unavailable")
  const secondRejected = expect(second).rejects.toThrow("WASM unavailable")
  const failed = workers[0]!
  failed.onmessage?.({ data: { type: "initialization-error", error: "WASM unavailable" } } as MessageEvent<WorkspaceAdmissionResponse>)
  await Promise.all([firstRejected, secondRejected])
  expect(failed.terminate).toHaveBeenCalledOnce()
  const retry = runWorkspaceAdmission(input())
  expect(workers).toHaveLength(2)
  workers[1]!.ready()
  await vi.waitFor(() => expect(workers[1]!.requests).toHaveLength(1))
  workers[1]!.reply({ id: workers[1]!.requests[0]!.id, result })
  await expect(retry).resolves.toEqual(result)
})

it("rejects active and queued work on a stalled worker and ignores its late result after retry", async () => {
  const { runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const stalled = runWorkspaceAdmission(input())
  workers[0]!.ready()
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(1))
  const rejected = expect(stalled).rejects.toThrow("timed out")
  const queued = expect(runWorkspaceAdmission({ ...input(), workspaceId: "waiting" })).rejects.toThrow("timed out")
  const old = workers[0]!
  await vi.advanceTimersByTimeAsync(60_000)
  await Promise.all([rejected, queued])
  expect(old.requests).toHaveLength(1)
  expect(old.terminate).toHaveBeenCalledOnce()
  const retry = runWorkspaceAdmission(input())
  let completed = false
  void retry.then(() => { completed = true })
  old.reply({ id: old.requests[0]!.id, result })
  old.ready()
  await Promise.resolve()
  expect(completed).toBe(false)
  expect(workers[1]!.requests).toHaveLength(0)
  workers[1]!.ready()
  await vi.waitFor(() => expect(workers[1]!.requests).toHaveLength(1))
  old.onerror?.({ preventDefault: vi.fn(), message: "late failure from retired worker" } as unknown as ErrorEvent)
  expect(workers[1]!.terminate).not.toHaveBeenCalled()
  workers[1]!.reply({ id: workers[1]!.requests[0]!.id, result })
  await expect(retry).resolves.toEqual(result)
})

it("keeps the initialized worker after a policy rejection so later valid admission can complete", async () => {
  const { runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const invalid = runWorkspaceAdmission(input())
  workers[0]!.ready()
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(1))
  const rejected = expect(invalid).rejects.toThrow("Invalid signature")
  workers[0]!.reply({ id: workers[0]!.requests[0]!.id, error: "Invalid signature" })
  await rejected
  const valid = runWorkspaceAdmission(input())
  expect(workers).toHaveLength(1)
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(2))
  workers[0]!.reply({ id: workers[0]!.requests[1]!.id, result })
  await expect(valid).resolves.toEqual(result)
  expect(workers[0]!.terminate).not.toHaveBeenCalled()
})

it("starts the worker before an admission is requested and waits for runtime readiness", async () => {
  const { warmWorkspaceAdmissionWorker, runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const warmed = warmWorkspaceAdmissionWorker()
  expect(workers).toHaveLength(1)
  let settled = false
  const admission = runWorkspaceAdmission(input()).then(value => { settled = true; return value })
  await Promise.resolve()
  expect(workers[0]!.requests).toHaveLength(0)
  expect(settled).toBe(false)
  workers[0]!.ready()
  await warmed
  await vi.waitFor(() => expect(workers[0]!.requests).toHaveLength(1))
  workers[0]!.reply({ id: workers[0]!.requests[0]!.id, result })
  await expect(admission).resolves.toEqual(result)
})

it("Given a finished admission, when the worker stays idle, then release it and restart it for the next board", async () => {
  const { runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const first = runWorkspaceAdmission(input())
  const idle = workers[0]!
  idle.ready()
  await vi.waitFor(() => expect(idle.requests).toHaveLength(1))
  idle.reply({ id: idle.requests[0]!.id, result })
  await expect(first).resolves.toEqual(result)

  await vi.advanceTimersByTimeAsync(30_000)
  expect(idle.terminate).toHaveBeenCalledOnce()

  const next = runWorkspaceAdmission(input())
  expect(workers).toHaveLength(2)
  const restarted = workers[1]!
  restarted.ready()
  await vi.waitFor(() => expect(restarted.requests).toHaveLength(1))
  restarted.reply({ id: restarted.requests[0]!.id, result })
  await expect(next).resolves.toEqual(result)
})

it("Given an open offline board, when admission idles and work resumes, then keep the ready worker until the board closes", async () => {
  const { prioritizeWorkspaceAdmission, runWorkspaceAdmission } = await import("./workspaceAdmissionClient")
  const stop = prioritizeWorkspaceAdmission(() => "board")
  const first = runWorkspaceAdmission(input())
  const ready = workers[0]!
  ready.ready()
  await vi.waitFor(() => expect(ready.requests).toHaveLength(1))
  ready.reply({ id: ready.requests[0]!.id, result })
  await first
  await vi.advanceTimersByTimeAsync(30_000)
  expect(ready.terminate).not.toHaveBeenCalled()

  const next = runWorkspaceAdmission(input())
  await vi.waitFor(() => expect(ready.requests).toHaveLength(2))
  ready.reply({ id: ready.requests[1]!.id, result })
  await expect(next).resolves.toEqual(result)
  stop()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(ready.terminate).toHaveBeenCalledOnce()
})

it("Given new admission arrives before worker retirement, when the old idle deadline passes, then finish the active and queued checks", async () => {
  const { runWorkspaceAdmission, warmWorkspaceAdmissionWorker } = await import("./workspaceAdmissionClient")
  const warm = warmWorkspaceAdmissionWorker()
  const worker = workers[0]!
  worker.ready()
  await warm
  await vi.advanceTimersByTimeAsync(29_000)

  const first = runWorkspaceAdmission(input())
  const next = runWorkspaceAdmission(input())
  await vi.advanceTimersByTimeAsync(2_000)
  expect(worker.terminate).not.toHaveBeenCalled()
  expect(worker.requests).toHaveLength(1)
  worker.reply({ id: worker.requests[0]!.id, result })
  await expect(first).resolves.toEqual(result)
  worker.reply({ id: worker.requests[1]!.id, result })
  await expect(next).resolves.toEqual(result)

  await vi.advanceTimersByTimeAsync(30_000)
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it("retries worker initialization after connectivity returns", async () => {
  const { warmWorkspaceAdmissionWorker } = await import("./workspaceAdmissionClient")
  const failedWarmup = warmWorkspaceAdmissionWorker()
  const failed = workers[0]!
  const failedResult = expect(failedWarmup).rejects.toThrow("module unavailable")
  failed.onmessage?.({ data: { type: "initialization-error", error: "module unavailable" } } as MessageEvent<WorkspaceAdmissionResponse>)
  await failedResult
  expect(failed.terminate).toHaveBeenCalledOnce()

  onlineListeners[0]!()
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  workers[1]!.ready()
  await expect(warmWorkspaceAdmissionWorker()).resolves.toBeUndefined()
})
