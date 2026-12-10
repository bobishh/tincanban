import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { test } from "node:test"
import ts from "typescript"
import { parse as parseVue } from "vue/compiler-sfc"

const root = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const config = require("../.dependency-cruiser.cjs")

test("Given real imports, when checking architecture, then reject forbidden edges and preserve public interfaces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tincanban-architecture-"))
  try {
    const files = {
      "tsconfig.app.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext" } }),
      "config.cjs": `module.exports = ${JSON.stringify(config)}`,
      "node_modules/vue/package.json": JSON.stringify({ name: "vue", main: "index.js" }),
      "node_modules/vue/index.js": "export const reactive = value => value",
      "node_modules/@vue/reactivity/package.json": JSON.stringify({ name: "@vue/reactivity", main: "index.js" }),
      "node_modules/@vue/reactivity/index.js": "export const reactive = value => value",
      "node_modules/@meta-uber/mesh-replication/package.json": JSON.stringify({
        name: "@meta-uber/mesh-replication", exports: { "./rusty-scope-authority": "./client.js" },
      }),
      "node_modules/@meta-uber/mesh-replication/client.js": "export const publish = () => {}",
      "src/app/publish.ts": 'export { publish } from "@meta-uber/mesh-replication/rusty-scope-authority"',
      "src/components/publish.ts": 'import { publish } from "@meta-uber/mesh-replication/rusty-scope-authority"; publish()',
      "src/components/allowed.ts": 'import { publish } from "../app/publish"; publish()',
      "src/components/Publish.vue": '<script setup lang="ts">import { publish } from "@meta-uber/mesh-replication/rusty-scope-authority"; publish()</script>',
      "src/domain/vue.ts": 'import { reactive } from "vue"; export const state = reactive({})',
      "src/domain/reactivity.ts": 'import { reactive } from "@vue/reactivity"; export const state = reactive({})',
      "src/domain/indirect.ts": 'export { state } from "./vue"',
      "src/sync/storage.ts": "export const read = () => 1",
      "src/domain/storage.ts": 'export { read } from "../sync/storage"',
      "src/ui/storage.ts": 'export { read } from "../sync/storage"',
      "src/public/publicReaderLeak.ts": 'export { publish } from "../app/publish"',
      "src/cycle/a.ts": 'export { b } from "./b"; export const a = 1',
      "src/cycle/b.ts": 'export { a } from "./a"; export const b = 2',
    }
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(directory, path)), { recursive: true })
      await writeFile(join(directory, path), source)
    }
    const result = spawnSync(process.execPath, [join(root, "node_modules/dependency-cruiser/bin/dependency-cruiser.mjs"),
      "src", "--config", "config.cjs", "--output-type", "json"], { cwd: directory, encoding: "utf8" })
    assert.ifError(result.error)
    assert.ok(result.stdout.trim().startsWith("{"), result.stderr)
    const { summary } = JSON.parse(result.stdout)
    const violates = (name, from) => summary.violations.some(row => row.rule.name === name && row.from === from)
    for (const [rule, from] of [
      ["ui-does-not-call-protocol-sdk", "src/components/publish.ts"],
      ["ui-does-not-call-protocol-sdk", "src/components/Publish.vue"],
      ["domain-does-not-initialize-vue", "src/domain/vue.ts"],
      ["domain-does-not-initialize-vue", "src/domain/reactivity.ts"],
      ["domain-does-not-initialize-vue", "src/domain/indirect.ts"],
      ["domain-does-not-depend-on-infrastructure", "src/domain/storage.ts"],
      ["ui-does-not-own-infrastructure", "src/ui/storage.ts"],
      ["public-reader-stays-anonymous", "src/public/publicReaderLeak.ts"],
      ["no-circular", "src/cycle/a.ts"],
    ]) assert.ok(violates(rule, from), `Missing architecture violation: ${rule} from ${from}`)
    for (const from of ["src/app/publish.ts", "src/components/allowed.ts"]) {
      assert.deepEqual(summary.violations.filter(row => row.from === from), [], `Allowed interface rejected: ${from}`)
    }
    assert.equal(summary.violations.some(row => row.rule.name === "no-unresolvable"), false, result.stdout)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const fullAdmissionEntrances = {
  evaluateCausalAdmissionFromFrontier: {
    "src/product-replica/workspaceAdmission.ts": ["extendAdmission"],
  },
  evaluateCausalAdmission: {
    "src/product-replica/workspaceHistoryImport.ts": ["importWorkspaceHistory", "admitOwnerReconnectHistory"],
  },
  admitOwnerReconnectHistory: {
    "src/app/useAppCore.ts": ["admitHistory"],
  },
  importWorkspaceHistory: {
    "src/product-replica/historicalAutomationAuthority.ts": ["admitHistoricalAutomationAuthority"],
    "src/sync/workspaceAdmissionWorker.ts": ["handleHistoryImport"],
    "src/sync/workspaceBasisAdmission.ts": ["admitWorkspaceBasis"],
    "src/sync/workspaceAdmissionClient.ts": ["runWorkspaceInitialImport"],
    "src/sync/workspaceHistoryRecoveryAdmission.ts": ["computeRecoveryAdmission"],
    "workers/automation/src/replica.ts": ["activate"],
  },
  handleHistoryImport: {
    "src/sync/workspaceAdmissionWorker.ts": ["handleAdmission"],
  },
  admitWorkspaceBasis: {
    "src/sync/workspaceDocumentWorker.ts": ["runDocumentOperation"],
  },
  runWorkspaceInitialImport: {
    "src/sync/workspaceAdmissionReuse.ts": ["admitImportedWorkspace"],
  },
  importReceivedWorkspace: {
    "src/sync/changeAuthorization.ts": ["importIncomingWorkspaceHistory", "recoverStoredWorkspaceAdmission"],
  },
  importIncomingWorkspaceHistory: {
    "src/stateCausalAdmission.ts": ["initialWorkspaceAdmission"],
    "src/sync/workspaceIncomingAdmission.ts": ["admitRemoteEvidence"],
    "src/sync/changeAuthorization.ts": ["validateIncomingChangeAuthorizations"],
  },
  validateIncomingChangeAuthorizations: {
    "src/sync/changeAuthorization.ts": ["validateIncomingChanges", "validateIncomingChangesWithProofStatus"],
  },
  validateIncomingChanges: {},
  validateIncomingChangesWithProofStatus: {},
  recoverStoredWorkspaceAdmission: {
    "src/sync/workspaceStartupAdmission.ts": ["admitStoredWorkspaceHistory"],
  },
  admitStoredWorkspaceEvidence: {
    "src/sync/changeAuthorization.ts": ["admitPreparedHistory"],
  },
  admitHistoricalAutomationAuthority: {
    "workers/automation/src/replica.ts": ["recoverAutomationAdmissionCheckpoint"],
  },
  recoverAutomationAdmissionCheckpoint: {
    "workers/automation/src/executionCoordinator.ts": ["managementInspectorNow"],
  },
}

function assertFullAdmissionEntrances(path, source) {
  function visit(node, enclosing) {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) enclosing = node.name?.getText(source)
    const name = ts.isPropertyAccessExpression(node) ? node.name
      : ts.isElementAccessExpression(node) ? node.argumentExpression
      : ts.isBindingElement(node) || ts.isImportSpecifier(node) || ts.isExportSpecifier(node) ? node.propertyName ?? node.name
      : ts.isIdentifier(node) ? node : undefined
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) &&
        /(?:workspaceHistoryImport|workspaceAdmissionClient|workspaceAdmissionReuse|workspaceBasisAdmission|changeAuthorization|historicalAutomationAuthority|tincanban_browser_policy|mesh-transport\/wasm)(?:\.\w+)?$/.test(node.moduleSpecifier.text)) {
      assert.ok(node.exportClause && ts.isNamedExports(node.exportClause), `${path} re-exports a full admission module`)
    }
    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && Object.hasOwn(fullAdmissionEntrances, name.text)) {
      const allowed = fullAdmissionEntrances[name.text][path] ?? []
      const parent = node.parent
      const declaration = ts.isIdentifier(node) && parent && (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) ||
        ts.isMethodSignature(parent)) && parent.name === node
      const nameOfProperty = ts.isIdentifier(node) && parent &&
        (ts.isPropertyAccessExpression(parent) && parent.name === node ||
         (ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
         (parent.name === node || parent.propertyName === node))
      const directCall = parent && ts.isCallExpression(parent) && parent.expression === node && allowed.includes(enclosing)
      const fallbackCall = parent && ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        ts.isParenthesizedExpression(parent.parent) && ts.isCallExpression(parent.parent.parent) &&
        parent.parent.parent.expression === parent.parent &&
        name.text === "evaluateCausalAdmissionFromFrontier" && allowed.includes(enclosing)
      const importReference = ts.isImportSpecifier(node) && !node.propertyName && allowed.length > 0
      const importBinding = ts.isBindingElement(node) && !node.propertyName && allowed.includes(enclosing) &&
        (path === "src/sync/workspaceAdmissionClient.ts" && name.text === "importWorkspaceHistory" ||
         path === "src/sync/workspaceDocumentWorker.ts" && name.text === "admitWorkspaceBasis" ||
         path === "src/sync/changeAuthorization.ts" && name.text === "admitStoredWorkspaceEvidence" ||
         path === "src/sync/changeAuthorization.ts" && name.text === "importReceivedWorkspace")
      assert.ok(declaration || nameOfProperty || directCall || fallbackCall || importReference || importBinding,
        `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} can access full admission through ${name.text}`)
    }
    ts.forEachChild(node, child => visit(child, enclosing))
  }
  visit(source)
}

test("Full causal admission stays inside the import boundary", async () => {
  for (const directory of ["src", "workers/automation/src", "vendor/meta-mesh/packages/mesh-workspace/src"]) {
    for (const name of await readdir(join(root, directory), { recursive: true })) {
      if (!/\.(ts|vue)$/.test(name) || name.endsWith(".test.ts") || name.endsWith(".d.ts") || name.includes("node_modules/")) continue
      const file = join(root, directory, name)
      const code = await readFile(file, "utf8")
      const { script, scriptSetup } = name.endsWith(".vue") ? parseVue(code).descriptor : {}
      const sources = name.endsWith(".vue") ? [script?.content, scriptSetup?.content].filter(Boolean) : [code]
      for (const source of sources) {
        assertFullAdmissionEntrances(relative(root, file), ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS))
      }
    }
  }
})

test("Full causal admission rejects aliases, re-exports and wrappers outside its import boundary", () => {
  for (const code of [
    'const replay = native.evaluateCausalAdmission',
    'const replay = policy.evaluateCausalAdmissionFromFrontier ?? native.evaluateCausalAdmissionFromFrontier',
    'const { evaluateCausalAdmission: replay } = native',
    'export { importWorkspaceHistory as sync } from "./workspaceHistoryImport"',
    'export * from "./workspaceHistoryImport"',
    'export * from "./workspaceBasisAdmission"',
    'function sync(input) { return admitWorkspaceBasis(input) }',
    'function sync(input) { return importWorkspaceHistory(input, policy) }',
    'function sync(input) { return client.runWorkspaceInitialImport(input) }',
    'async function sync(input) { return (await import("./workspaceHistoryImport")).admitOwnerReconnectHistory(input) }',
    'function sync(input) { return importIncomingWorkspaceHistory(input) }',
    'const replay = recoverStoredWorkspaceAdmission',
    'export * from "@meta-uber/mesh-transport/wasm"',
    'export * from "../vendor/browser-policy/tincanban_browser_policy.js"',
  ]) {
    const path = "src/sync/ordinaryWorkspaceSync.ts"
    assert.throws(() => assertFullAdmissionEntrances(path, ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true)))
  }
})

test("Owner reconnect supplies admission from the application import boundary", () => {
  const path = "src/app/useAppCore.ts"
  const code = 'const adapter = { async admitHistory(input) { return (await import("./workspaceHistoryImport")).admitOwnerReconnectHistory(input) } }'
  assertFullAdmissionEntrances(path, ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true))
})

test("Retained frontier admission can call its application policy default in place", () => {
  const path = "src/product-replica/workspaceAdmission.ts"
  const code = 'function extendAdmission() { return (policy.evaluateCausalAdmissionFromFrontier ?? app.evaluateCausalAdmissionFromFrontier)(frontier, input) }'
  assertFullAdmissionEntrances(path, ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true))
})
