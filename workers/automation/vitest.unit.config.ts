import { defineConfig } from "vitest/config"
import { browserPolicyAlias } from "../../scripts/browser-policy-alias.mjs"
export default defineConfig({ resolve: { alias: [browserPolicyAlias] },
  test: { include: ["tests/**/*.test.ts"], exclude: ["tests/**/*.runtime.test.ts"], setupFiles: ["../../src/testSetup.ts"] } })
