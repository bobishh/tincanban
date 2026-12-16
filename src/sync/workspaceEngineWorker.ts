import { initializePolicyBrowserRuntime } from "../iroh"
import { updateWorkerTelemetryConsent, type WorkerTelemetryConsent } from "./telemetryConfig"

type WorkspaceEngineWorkerRequest = {
  kind: "workspace-engine"
  config: string
  initial: string
  checkpoint: string | undefined
  action: string
  now: number
}

export type WorkspaceEngineWorkerJob = {
  id: number
  request: WorkspaceEngineWorkerRequest
  telemetryEnabled?: boolean
}

export type WorkspaceEngineWorkerReply =
  | { id: number; result: string }
  | { id: number; error: string; fatal?: true }

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkspaceEngineWorkerJob | WorkerTelemetryConsent>) => void) | null
  postMessage(response: WorkspaceEngineWorkerReply): void
}

scope.onmessage = ({ data }) => {
  updateWorkerTelemetryConsent(data.telemetryEnabled === true)
  if ("type" in data) return
  const { id, request } = data
  void initializePolicyBrowserRuntime().then(async () => {
    try {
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
