import { readFileSync } from "node:fs"
import { startupBudgetFiles } from "./scripts/build-budget-files.mjs"

const manifest = JSON.parse(readFileSync(new URL("./dist/.vite/manifest.json", import.meta.url), "utf8"))
const privateStartup = startupBudgetFiles(manifest, "private")
const publicStartup = startupBudgetFiles(manifest, "public")

export default [
  // Stable board routes, public-delivery scheduling and optional OTel admission add 11 kB.
  // Signing, projection, delivery transport and the OTel SDK load on demand.
  // Identity registration gates and all-workspace export controls add 25 kB of app wiring;
  // enrollment protocol code remains loaded on demand.
  { name: "initial JavaScript (private app and static dependencies)", path: privateStartup.js, limit: "300 kB" },
  // Shared reading typography and window controls fit within 11 kB compressed.
  { name: "application CSS (private app and static dependencies)", path: privateStartup.css, limit: "13 kB" },
  { name: "public reader JavaScript", path: publicStartup.js, limit: "235 kB" },
  // Shared keyboard focus frames add 24 bytes to the previous public CSS budget.
  { name: "public reader CSS", path: publicStartup.css, limit: "10.6 kB" },
  { name: "Markdown renderer (loaded on demand)", path: "dist/assets/MarkdownContent-*.js", limit: "40 kB" },
  { name: "Markdown styles (loaded on demand)", path: "dist/assets/MarkdownContent-*.css", limit: "1 kB" },
  { name: "Automerge WebAssembly", path: "dist/assets/automerge-*.wasm", limit: "1.1 MB" },
  { name: "transport WebAssembly (loaded on network demand)", path: "dist/assets/meta_mesh_bg-*.wasm", limit: "2.3 MB" },
  // The policy includes the MetaMesh workspace engine for local access.
  // The size-optimized build is 1,323,507 bytes Brotli, 123,507 bytes above the previous limit.
  { name: "policy WebAssembly (required for local access)", path: "dist/assets/tincanban_browser_policy_bg-*.wasm", limit: "1.324 MB" },
]
