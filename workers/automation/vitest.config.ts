import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { browserPolicyAlias } from "../../scripts/browser-policy-alias.mjs";

const artifactConfig = process.env.TINCANBAN_AUTOMATION_RUNTIME_CONFIG;

export default defineConfig({
  define: { __TINCANBAN_BUILD_COMMIT__: JSON.stringify("runtime-test") },
  resolve: { alias: [browserPolicyAlias] },
  plugins: [cloudflareTest({
    remoteBindings: false,
    miniflare: {
      bindings: { REFLUX_ORIGIN: "" },
      durableObjects: { AUTOMATION: { className: "AutomationCoordinator", useSQLite: true } },
      // Workerd can load the captured bundle directly as a native module.
      // Sending it through Vite's WebSocket RPC also inlines its large source map.
      ...(artifactConfig ? { modulesRules: [{ type: "ESModule", include: ["**/bundle/index.js"], fallthrough: true }] } : {}),
    },
    wrangler: { configPath: artifactConfig ?? "./wrangler.jsonc" },
  })],
  test: { include: ["tests/**/*.runtime.test.ts"],
    ...((process.env.TINCANBAN_AUTOMATION_REAL_RUSTY || process.env.TINCANBAN_AUTOMATION_ARCHIVE_PACKET) ? { globalSetup: [
      ...(process.env.TINCANBAN_AUTOMATION_REAL_RUSTY ? ["./tests/realRusty.setup.ts"] : []),
      ...(process.env.TINCANBAN_AUTOMATION_ARCHIVE_PACKET ? ["./tests/archivePacket.setup.ts"] : []),
    ] } : {}) },
});
