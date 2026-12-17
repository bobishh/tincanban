import { workspaceWasm, type WorkspaceWasm } from "./workspaceWorkers"
import { initializePolicyBrowserRuntime } from "../iroh"
import { updateWorkerTelemetryConsent, type WorkerTelemetryConsent } from "../diagnostics/telemetryConfig"
import type { ArchiveRetention, HistoryArchiveJob, HistoryArchiveResult, HistoryRecoveryExportJob, HistoryRecoveryExportResult } from "../recovery/peerHistoryArchiveOperation"

export type WorkspaceEngineWorkerRequest = {
  kind: "workspace-engine"
  config: string
  initial: string
  checkpoint: string | undefined
  action: string
  now: number
} | { kind: "retain-archive"; job: ArchiveRetention } | { kind: "history-archive"; job: HistoryArchiveJob } | { kind: "history-recovery-export"; job: HistoryRecoveryExportJob }

export type WorkspaceEngineWorkerJob = {
  id: number
  request: WorkspaceEngineWorkerRequest
  telemetryEnabled?: boolean
}

export type WorkspaceEngineWorkerReply =
  | { id: number; result: string | { verified: ArchiveRetention["baseline"] } | HistoryArchiveResult | HistoryRecoveryExportResult }
  | { id: number; error: string; fatal?: true }

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkspaceEngineWorkerJob | WorkerTelemetryConsent | WorkspaceWasm>) => void) | null
  postMessage(response: WorkspaceEngineWorkerReply): void
}

scope.onmessage = ({ data }) => {
  if ("type" in data && data.type === "workspace-wasm") {
    Object.assign(workspaceWasm, data)
    return
  }
  updateWorkerTelemetryConsent(data.telemetryEnabled === true)
  if ("type" in data) return
  const { id, request } = data
  void initializePolicyBrowserRuntime().then(async () => {
    try {
      if (request.kind === "retain-archive") {
        const { retainArchive } = await import("../recovery/peerHistoryArchiveOperation")
        scope.postMessage({ id, result: await retainArchive(request.job, () => {}) })
        return
      }
      if (request.kind === "history-archive") {
        const { executeHistoryArchiveJob } = await import("../recovery/peerHistoryArchiveOperation")
        const result = await executeHistoryArchiveJob(request.job, () => {})
        scope.postMessage({ id, result })
        return
      }
      if (request.kind === "history-recovery-export") {
        const { executeHistoryRecoveryExport } = await import("../recovery/peerHistoryArchiveOperation")
        scope.postMessage({ id, result: await executeHistoryRecoveryExport(request.job) })
        return
      }
      const { evaluateWorkspace } = await import("../vendor/browser-policy/tincanban_browser_policy.js")
      const result = evaluateWorkspace(request.config, request.initial, request.checkpoint, request.action, request.now)
      scope.postMessage({ id, result })
    } catch (error) {
      scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }, error => {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error), fatal: true })
  })
}
