import { defineConfig } from "vitest/config"
import vue from "@vitejs/plugin-vue"
import { browserPolicyAlias } from "./scripts/browser-policy-alias.mjs"

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [vue()],
        resolve: { alias: [browserPolicyAlias] },
        test: { name: "tincanban", include: ["{src,verification}/**/*.test.ts"],
          exclude: ["**/*.native.test.ts"], setupFiles: ["./src/testSetup.ts"] },
      },
      {
        extends: "./vendor/meta-mesh/vitest.config.ts",
        root: "./vendor/meta-mesh",
        test: { name: "meta-mesh", include: ["packages/**/*.test.ts"],
          exclude: ["**/*.native.test.ts", "**/serviceLoginCli.integration.test.ts", "**/node_modules/**"] },
      },
    ],
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage/unit",
      include: ["src/**/*.ts", "src/**/*.vue"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "src/testSetup.ts", "src/vendor/**"],
      reporter: ["text-summary", "html", "json", "json-summary", "lcov"],
      reportOnFailure: true,
      thresholds: {
        statements: 47, branches: 41, functions: 45, lines: 51,
        "src/app/keeper/keeperPairing.ts": { statements: 95, branches: 95, functions: 95, lines: 95 },
      },
    },
  },
})
