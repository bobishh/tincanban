import type { WorkspaceAdmissionInput, WorkspaceAdmissionResult, WorkspaceAdmissionSource } from "../product-replica"
import type { WorkspaceAdmissionRequest, WorkspaceAdmissionResponse } from "./workspaceAdmissionWorkerContract"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import type { WorkspaceAccessInput } from "./workspaceAccessInput"
import type { WorkspaceRole } from "../domain/permissions"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import { telemetryConfig, watchWorkerTelemetryConsent } from "./telemetryConfig"

type PolicyResult = WorkspaceAdmissionResult | WorkspaceRole
type PolicyJob = { request: WorkspaceAdmissionRequest; resolve(result: PolicyResult): void; reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> }
let worker: Worker | undefined
let unwatchTelemetry: (() => void) | undefined
let workerReady: Promise<void> | undefined
let resolveWorkerReady: (() => void) | undefined
let rejectReady: ((error: Error) => void) | undefined
let nextId = 0
const waiting: PolicyJob[] = []
let active: PolicyJob | undefined
let readForegroundWorkspace: (() => string) | undefined
let promotions = 0
const admissionDeadlineMs = 60_000
const workerReadinessDeadlineMs = 15_000
const workerIdleMs = 30_000
let onlineWarmupInstalled = false
let workerReadinessTimer: ReturnType<typeof setTimeout> | undefined
let workerIdleTimer: ReturnType<typeof setTimeout> | undefined

function releaseWorker(target: Worker) {
  clearTimeout(workerReadinessTimer)
  clearTimeout(workerIdleTimer)
  workerReadinessTimer = undefined
  workerIdleTimer = undefined
  rejectReady = undefined
  target.terminate()
  unwatchTelemetry?.()
  unwatchTelemetry = undefined
  worker = undefined
  workerReady = undefined
  resolveWorkerReady = undefined
  promotions = 0
}

function failWorker(target: Worker, error: Error) {
  if (worker !== target) return
  rejectReady?.(error)
  releaseWorker(target)
  if (active) { rejectJob(active, error); active = undefined }
  for (const job of waiting.splice(0)) rejectJob(job, error)
}

function scheduleIdleRelease(target: Worker) {
  clearTimeout(workerIdleTimer)
  workerIdleTimer = undefined
  if (active || waiting.length) return
  // An open board needs the ready runtime even if the network disappears.
  // Unused workers can release their WASM memory.
  workerIdleTimer = setTimeout(() => {
    if (worker === target && !active && !waiting.length && !readForegroundWorkspace?.()) releaseWorker(target)
  }, workerIdleMs)
}

function admissionWorker(): Worker {
  if (worker) return worker
  // Browser failures must reject admission, never fall back to blocking UI.
  const target = new Worker(new URL("./workspaceAdmissionWorker.ts", import.meta.url), { type: "module", name: "workspace-admission" })
  worker = target
  unwatchTelemetry = watchWorkerTelemetryConsent(target)
  target.onmessage = (event: MessageEvent<WorkspaceAdmissionResponse>) => {
    if (worker !== target) return
    const response = event.data
    if ("type" in response) {
      if (response.type === "ready") {
        if (workerReadinessTimer) clearTimeout(workerReadinessTimer)
        workerReadinessTimer = undefined
        resolveWorkerReady?.()
        resolveWorkerReady = undefined
        rejectReady = undefined
        scheduleIdleRelease(target)
      } else failWorker(target, new Error(response.error))
      return
    }
    if (!active || active.request.id !== response.id) return
    if ("error" in response && response.fatal) { failWorker(target, new Error(response.error)); return }
    const job = active
    active = undefined
    clearTimeout(job.timer)
    if ("error" in response) job.reject(response.boundaryPending ? new WorkspaceBoundaryPendingError() : new Error(response.error))
    else job.resolve("role" in response ? response.role : response.result)
    dispatchNext(target)
  }
  target.onerror = event => { event.preventDefault(); failWorker(target, new Error(`Workspace admission worker failed: ${event.message}`)) }
  target.onmessageerror = () => failWorker(target, new Error("Workspace admission worker response could not be decoded"))
  workerReady = new Promise<void>((resolve, reject) => {
    resolveWorkerReady = resolve
    rejectReady = reject
  })
  workerReadinessTimer = setTimeout(() => failWorker(target, new Error("Workspace admission worker initialization timed out")), workerReadinessDeadlineMs)
  // Prewarming has no waiter yet; keep a rejected readiness promise handled.
  void workerReady.catch(() => {})
  return worker
}

/** Prioritize the selected board when the shared worker can take another job. */
export function prioritizeWorkspaceAdmission(readWorkspaceId: () => string) {
  readForegroundWorkspace = readWorkspaceId
  return () => {
    if (readForegroundWorkspace !== readWorkspaceId) return
    readForegroundWorkspace = undefined
    if (worker) scheduleIdleRelease(worker)
  }
}

function nextJob(): PolicyJob {
  const foregroundWorkspace = readForegroundWorkspace?.()
  // Leave room for background work while the foreground keeps submitting checks.
  const preferred = foregroundWorkspace && promotions < 2 ? waiting.findIndex(({ request }) =>
    (request.kind === "access" ? request.input.snapshot.workspaceId : request.input.workspaceId) === foregroundWorkspace) : -1
  const index = Math.max(0, preferred)
  promotions = index > 0 ? promotions + 1 : 0
  return waiting.splice(index, 1)[0]!
}

function dispatchNext(target: Worker) {
  while (!active && waiting.length) {
    const job = nextJob()
    const { request } = job
    try {
      active = job
      postPolicyRequest(target, request)
    } catch (error) {
      active = undefined
      rejectJob(job, error instanceof Error ? error : new Error(String(error)))
    }
  }
  scheduleIdleRelease(target)
}

function postPolicyRequest(target: Worker, request: WorkspaceAdmissionRequest): void {
  const telemetryEnabled = telemetryConfig().enabled
  if (request.kind === "access") { target.postMessage({ ...request, telemetryEnabled }, []); return }
  // Transfer private copies. The caller still owns the exact bytes committed
  // with its evidence hash, including after a failed job or a retry.
  const remote = request.input.remote.slice()
  const local = request.input.local?.slice()
  const buffers = [remote.buffer, ...(local ? [local.buffer] : [])]
  target.postMessage({ ...request, telemetryEnabled, input: { ...request.input, remote, local } }, buffers as ArrayBuffer[])
}

function rejectJob(job: PolicyJob, error: Error) {
  clearTimeout(job.timer)
  job.reject(error)
}

export async function warmWorkspaceAdmissionWorker(): Promise<void> {
  if (typeof window === "undefined") return
  installOnlineWarmup()
  const target = admissionWorker()
  const ready = workerReady
  if (!ready) return
  await ready
  if (worker !== target) throw new Error("Workspace admission worker was replaced while starting")
}

function installOnlineWarmup() {
  if (onlineWarmupInstalled) return
  onlineWarmupInstalled = true
  window.addEventListener("online", () => { void warmWorkspaceAdmissionWorker().catch(() => {}) })
}

export async function runWorkspaceAdmission(input: WorkspaceAdmissionInput): Promise<WorkspaceAdmissionResult> {
  const { history, receivedBasis, ...source } = input
  if (typeof window === "undefined") {
    const [{ computeWorkspaceAdmission }, { WasmStateCore }] = await Promise.all([
      import("../product-replica"), import("../vendor/browser-policy/tincanban_browser_policy.js"),
    ])
    return computeWorkspaceAdmission({ ...source, history, receivedBasis }, WasmStateCore)
  }
  const result = history.kind === "basis"
    ? await runAdmissionFromStoredBasis(source, history.basis, "admission")
    : await runPolicyRequest({ ...source, history }, "admission")
  if (typeof result === "string") throw new Error("Workspace admission response has the wrong type")
  return result
}

/** Separate request for history with no local verified frontier. */
export async function runWorkspaceInitialImport(input: WorkspaceAdmissionSource): Promise<WorkspaceAdmissionResult> {
  if (typeof window === "undefined") {
    const [{ importWorkspaceHistory }, { WasmStateCore }] = await Promise.all([
      import("../product-replica/workspaceHistoryImport"), import("../vendor/browser-policy/tincanban_browser_policy.js"),
    ])
    return importWorkspaceHistory(input, WasmStateCore)
  }
  const { receivedBasis, ...source } = input
  const result = receivedBasis
    ? await runAdmissionFromStoredBasis(source, receivedBasis, "import")
    : await runPolicyRequest(source, "import")
  if (typeof result === "string") throw new Error("Workspace import response has the wrong type")
  return result
}

async function runAdmissionFromStoredBasis(source: Omit<WorkspaceAdmissionSource, "receivedBasis">,
  basis: NonNullable<WorkspaceAdmissionSource["receivedBasis"]>, mode: "admission" | "import") {
  const [{ stateRuntime }, { runBasisAdmissionInWorker }] = await Promise.all([
    import("../stateContext"), import("./workspaceDocumentWorkerClient"),
  ])
  const profile = stateRuntime.currentProfile
  const coordinates = receivedHistoryBasisIdentity(basis)
  if (!profile || typeof coordinates?.baselineId !== "string" || typeof coordinates.genesisHash !== "string") {
    throw new WorkspaceBoundaryPendingError()
  }
  const { personId, publicKey: identityKey } = profile.identity
  const { deviceId, publicKey: deviceKey } = profile.device
  const certificate = profile.certificate.signature
  const result = await runBasisAdmissionInWorker(source, { baselineId: coordinates.baselineId,
    genesisHash: coordinates.genesisHash, personId }, mode)
  const current = stateRuntime.currentProfile
  if (current?.identity.personId !== personId || current.identity.publicKey !== identityKey ||
    current.device.deviceId !== deviceId || current.device.publicKey !== deviceKey ||
    current.certificate.signature !== certificate) throw new Error("Identity changed during history admission")
  return result
}

export async function runWorkspaceAccess(input: WorkspaceAccessInput, diagnosticsEnabled = false): Promise<WorkspaceRole> {
  const result = await runPolicyRequest(input, "access", diagnosticsEnabled)
  if (typeof result !== "string") throw new Error("Workspace access response has the wrong type")
  return result
}

async function runPolicyRequest(input: WorkspaceAdmissionInput | WorkspaceAdmissionSource | WorkspaceAccessInput,
  kind: "admission" | "import" | "access", diagnosticsEnabled = false): Promise<PolicyResult> {
  await warmWorkspaceAdmissionWorker()
  return new Promise<PolicyResult>((resolve, reject) => {
    const id = ++nextId
    const target = worker
    if (!target) { reject(new Error("Workspace admission worker is unavailable")); return }
    const request: WorkspaceAdmissionRequest = kind === "access"
      ? { id, kind, input: input as WorkspaceAccessInput, diagnosticsEnabled }
      : kind === "import" ? { id, kind, input: input as WorkspaceAdmissionSource }
        : { id, input: input as WorkspaceAdmissionInput }
    const timer = setTimeout(() => failWorker(target, new Error("Workspace admission worker timed out")), admissionDeadlineMs)
    waiting.push({ request, resolve, reject, timer })
    dispatchNext(target)
  })
}
