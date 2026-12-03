import { fileURLToPath } from "node:url"

// SDK dependencies and application admission must share one WASM heap.
export const browserPolicyAlias = {
  find: /^@meta-uber\/mesh-transport\/wasm$/,
  replacement: fileURLToPath(new URL("../src/vendor/browser-policy/tincanban_browser_policy.js", import.meta.url)),
}
