// Compiled code is cloneable. Each worker still owns its instance and memory.
export type WorkspaceWasm = { type: "workspace-wasm"; automerge?: WebAssembly.Module; policy?: WebAssembly.Module }
export const workspaceWasm: WorkspaceWasm = { type: "workspace-wasm" }

export async function compileWorkspaceModule(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Workspace module unavailable (HTTP ${response.status})`)
  if (response.headers.get("content-type") === "application/wasm") return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

// Both workers share storage code with the window. Only the window may spawn them.
export const workspaceWorkers = {
  document: unavailable,
  engine: unavailable,
}

function unavailable(): Worker {
  throw new Error("Workspace workers require a browser host")
}
