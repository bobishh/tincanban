import { initializeWasm, isWasmInitialized } from "@automerge/automerge/slim"
import automergeWasmUrl from "@automerge/automerge/automerge.wasm?url"
import { compileWorkspaceModule, workspaceWasm } from "./runtime/workspaceWorkers"

let automergeReady: Promise<void> | undefined

export function initializeAutomerge(): Promise<void> {
  return (automergeReady ??= loadAutomerge())
}

async function loadAutomerge() {
  if (isWasmInitialized()) return
  workspaceWasm.automerge ??= await compileWorkspaceModule(automergeWasmUrl)
  // The slim API forwards module_or_path to wasm-bindgen, but its declaration omits compiled modules.
  const initialize = initializeWasm as (module: WebAssembly.Module) => Promise<void>
  await initialize(workspaceWasm.automerge)
}
