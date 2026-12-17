import { workspaceWasm, workspaceWorkers } from "./runtime/workspaceWorkers"

function start(worker: Worker) {
  if (workspaceWasm.policy || workspaceWasm.automerge) worker.postMessage(workspaceWasm)
  return worker
}

workspaceWorkers.document = () => start(new Worker(new URL("./runtime/workspaceDocumentWorker.ts", import.meta.url), {
  type: "module", name: "workspace-document",
}))
workspaceWorkers.engine = () => start(new Worker(new URL("./runtime/workspaceEngineWorker.ts", import.meta.url), {
  type: "module", name: "workspace-engine",
}))
