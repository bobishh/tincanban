import { telemetryConfig, watchWorkerTelemetryConsent } from "./telemetryConfig"
import type { WorkspaceEngineWorkerJob, WorkspaceEngineWorkerReply } from "./workspaceEngineWorker"

type EngineJob = { resolve(result: string): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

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
  const target = new Worker(new URL("./workspaceEngineWorker.ts", import.meta.url), { type: "module", name: "workspace-engine" })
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
  const target = engineWorker()
  clearTimeout(idleTimer)
  idleTimer = undefined
  return new Promise<string>((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => retire(target, new Error("Workspace engine evaluation timed out")), engineJobTimeoutMs)
    pending.set(id, { resolve, reject, timer })
    const job: WorkspaceEngineWorkerJob = {
      id,
      request: { kind: "workspace-engine", config, initial, checkpoint, action, now },
      telemetryEnabled: telemetryConfig().enabled,
    }
    try { target.postMessage(job) }
    catch (error) { retire(target, new Error(String(error))) }
  })
}
