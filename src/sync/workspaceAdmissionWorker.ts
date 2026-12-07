import policyInit, { WasmStateCore } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { initializeAutomerge } from "../crdt"
import { computeWorkspaceAdmission } from "../product-replica"
import { importWorkspaceHistory } from "../product-replica/workspaceHistoryImport"
import type { WorkspaceAdmissionRequest, WorkspaceAdmissionResponse } from "./workspaceAdmissionWorkerContract"
import { decideWorkspaceAccessInWorker } from "./workspaceAccessWorker"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import { updateWorkerTelemetryConsent, type WorkerTelemetryConsent } from "./telemetryConfig"

type AdmissionMessage = WorkspaceAdmissionRequest & { telemetryEnabled: boolean }

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<AdmissionMessage | WorkerTelemetryConsent>) => void) | null
  postMessage(response: WorkspaceAdmissionResponse, transfer?: Transferable[]): void
}
const ready = Promise.all([initializeAutomerge(), policyInit()])
void ready.then(
  () => scope.postMessage({ type: "ready" }),
  error => scope.postMessage({ type: "initialization-error", error: error instanceof Error ? error.message : String(error) }),
)
let queue = Promise.resolve()
scope.onmessage = event => {
  const { data } = event
  updateWorkerTelemetryConsent(data.telemetryEnabled === true)
  if ("type" in data) return
  queue = queue.then(() => handleAdmission(data)).catch(() => undefined)
}

async function handleAdmission(request: WorkspaceAdmissionRequest) {
  const { id } = request
  try { await ready }
  catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error), fatal: true })
    return
  }
  if (request.kind === "access") {
    scope.postMessage(await decideWorkspaceAccessInWorker(request, ready.then(([, wasm]) => wasm)))
    return
  }
  let response: WorkspaceAdmissionResponse
  try {
    const result = request.kind === "import"
      ? handleHistoryImport(request)
      : computeWorkspaceAdmission({ ...request.input, now: Date.now() }, WasmStateCore)
    response = { id, result }
  } catch (error) {
    response = { id, error: error instanceof Error ? error.message : String(error) }
    if (error instanceof WorkspaceBoundaryPendingError) response.boundaryPending = true
  }
  const bytes = "result" in response ? response.result.authorizedDocument : undefined
  const buffer = bytes?.buffer
  if (buffer instanceof ArrayBuffer && bytes?.byteLength === buffer.byteLength) scope.postMessage(response, [buffer])
  else scope.postMessage(response)
}

function handleHistoryImport(request: Extract<WorkspaceAdmissionRequest, { kind: "import" }>) {
  return importWorkspaceHistory({ ...request.input, now: Date.now() }, WasmStateCore)
}
