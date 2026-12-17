import { defineConfig } from "vitest/config"
import vue from "@vitejs/plugin-vue"
import { resolve } from "node:path"
import { browserPolicyAlias } from "./scripts/browser-policy-alias.mjs"

const rusty = process.env.TINCANBAN_RUSTY_BINARY ?? resolve("../mesh-lighthouse/target/debug/mesh-lighthouse")
const loginVerifier = process.env.META_MESH_VERIFY_SERVICE_LOGIN_BIN ?? resolve("vendor/meta-mesh/target/debug/examples/verify_service_login")

export default defineConfig({
  test: {
    // Native services and identity key derivation share the runner's CPU budget.
    fileParallelism: false,
    testTimeout: 30_000,
    env: { TINCANBAN_RUSTY_BINARY: rusty, META_MESH_VERIFY_SERVICE_LOGIN_BIN: loginVerifier },
    projects: [
      {
        extends: true,
        plugins: [vue()],
        resolve: { alias: [browserPolicyAlias] },
        test: { name: "tincanban-native", include: ["src/**/*.native.test.ts"], setupFiles: ["./src/nativeTestSetup.ts", "./src/testSetup.ts"] },
      },
      {
        extends: "./vendor/meta-mesh/vitest.config.ts",
        root: "./vendor/meta-mesh",
        test: { name: "meta-mesh-native", include: ["packages/**/*.native.test.ts",
          "packages/mesh-identity/src/serviceLoginCli.integration.test.ts"], exclude: ["**/node_modules/**"],
          testTimeout: 30_000, fileParallelism: false,
          env: { TINCANBAN_RUSTY_BINARY: rusty, MESH_RUSTY_BINARY: rusty, META_MESH_VERIFY_SERVICE_LOGIN_BIN: loginVerifier } },
      },
    ],
  },
})
