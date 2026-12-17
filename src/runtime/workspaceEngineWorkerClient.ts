import { workspaceWorkers } from "./workspaceWorkers"
import { telemetryConfig, watchWorkerTelemetryConsent } from "../diagnostics/telemetryConfig"
import type { WorkspaceEngineWorkerJob, WorkspaceEngineWorkerReply, WorkspaceEngineWorkerRequest } from "./workspaceEngineWorker"

type EngineResult = Extract<WorkspaceEngineWorkerReply, { result: unknown }>["result"]

type EngineJob = { resolve(result: EngineResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

const pending = new Map<number, EngineJob>()
const engineJobTimeoutMs = 60_000
const engineIdleReleaseMs = 30_000

let worker: Worker | undefined
let unwatchTelemetry: (() => void) | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let nextId = 0

function scheduleIdleRelease(target: Worker) {
  clearTimeout(idleTimer)
  if (pending.size) return
  idleTimer = setTimeout(() => {
    if (!pending.size) retire(target)
  }, engineIdleReleaseMs)
}

function retire(target: Worker, error?: Error): void {
  if (worker !== target) return
  clearTimeout(idleTimer)
  idleTimer = undefined
  target.terminate()
  unwatchTelemetry?.()
  unwatchTelemetry = undefined
  worker = undefined
  for (const job of pending.values()) {
    clearTimeout(job.timer)
    job.reject(error ?? new Error("Workspace engine worker stopped"))
  }
  pending.clear()
}

function engineWorker(): Worker {
  if (worker) return worker
  const target = workspaceWorkers.engine()
  worker = target
  unwatchTelemetry = watchWorkerTelemetryConsent(target)
  target.onmessage = ({ data }: MessageEvent<WorkspaceEngineWorkerReply>) => {
    if (worker !== target) return
    const job = pending.get(data.id)
    if (!job) return
    if ("error" in data && data.fatal) { retire(target, new Error(data.error)); return }
    pending.delete(data.id)
    clearTimeout(job.timer)
    if ("error" in data) job.reject(new Error(data.error))
    else job.resolve(data.result)
    if (pending.size === 0) scheduleIdleRelease(target)
  }
  target.onerror = event => {
    event.preventDefault()
    retire(target, new Error(event.message || "Workspace engine evaluation failed"))
  }
  target.onmessageerror = () => retire(target, new Error("Workspace engine result could not be decoded"))
  return target
}

/** Run MetaMesh workspace-engine WASM transitions off both the UI thread and the board document worker. */
export async function evaluateWorkspaceInWorker(
  config: string,
  initial: string,
  checkpoint: string | undefined,
  action: string,
  now: number,
): Promise<string> {
  if (typeof Worker === "undefined") {
    const { evaluateWorkspace } = await import("../vendor/browser-policy/tincanban_browser_policy.js")
    return evaluateWorkspace(config, initial, checkpoint, action, now)
  }
  const result = await runEngineJob({ kind: "workspace-engine", config, initial, checkpoint, action, now })
  if (typeof result !== "string") throw new Error("Workspace engine returned an unexpected result")
  return result
}

export async function runEngineJob(request: WorkspaceEngineWorkerRequest, transfer: Transferable[] = []): Promise<EngineResult> {
  const target = engineWorker()
  clearTimeout(idleTimer)
  idleTimer = undefined
  return new Promise<EngineResult>((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => retire(target, new Error("Workspace engine evaluation timed out")),
      request.kind === "history-recovery-export" ? 300_000 : engineJobTimeoutMs)
    pending.set(id, { resolve, reject, timer })
    const job: WorkspaceEngineWorkerJob = {
      id,
      request,
      telemetryEnabled: telemetryConfig().enabled,
    }
    try { target.postMessage(job, transfer) }
    catch (error) { retire(target, new Error(String(error))) }
  })
}
