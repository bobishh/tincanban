import { deepEqual } from "node:assert/strict";
import { test } from "node:test";
import { findBulkAutomergeOperations, findWorkerBypasses } from "./check-main-thread-automerge.mjs";

test("bulk Automerge work is found through aliases, extracted methods and local wrappers", () => {
  const operations = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    import { load as decode, getChangesMetaSince as changes } from "@automerge/automerge/slim"
    import * as am from "@automerge/automerge"
    function decodeInHelper(bytes) { return () => decode(bytes) }
    export const extracted = am["loadIncremental"]
    const calculateHistory = doc => changes(doc, [])
    const { getAllChanges: all } = am
  `);
  deepEqual(operations.map(({ operation }) => operation), ["load", "loadIncremental", "getChangesMetaSince", "getAllChanges"]);
});

test("the browser cannot route around the document worker through a local helper or a barrel export", () => {
  const operations = findWorkerBypasses("src/sync/newHelper.ts", `
    import type { WorkspaceDocumentInspection } from "./workspaceDocumentInspection"
    import { type HistoryEntry } from "../domain/history"
    import { inspectWorkspaceDocument as inspect } from "./workspaceDocumentInspection"
    import { prepareWorkspaceReplicaDelta as prepare } from "../product-replica"
    const run = async () => (await import("../product-replica")).readWorkspaceReplicaSnapshot()
    const lazy = () => import("./workspaceDocumentInspection")
    const direct = () => require("./workspaceReviewProjection")
    const okay = () => inspectDocument({ kind: "metadata", bytes })
  `);
  deepEqual(operations.map(({ operation }) => operation), [
    "inspectWorkspaceDocument", "workspace-document-worker-bypass", "prepareWorkspaceReplicaDelta",
    "readWorkspaceReplicaSnapshot", "workspace-document-worker-bypass", "workspace-document-worker-bypass",
  ]);
});

test("bounded reads, unrelated APIs and type imports pass", () => {
  const operations = findBulkAutomergeOperations("src/stateLocal.ts", `
    import * as am from "@automerge/automerge/slim"
    import type { load } from "@automerge/automerge"
    import { load as readConfig } from "./settings"
    type Decoder = typeof load
    const previous = am.getChangeByHash(doc, head)
    const heads = am.getHeads(doc)
    const settings = readConfig()
  `);
  deepEqual(operations, []);
});

test("legacy loading wrappers and history reads from an unverified frontier cannot silently spread", () => {
  const calls = findWorkerBypasses("src/sync/newHelper.ts", `
    import { readWorkspaceBundleV2 as decode } from "../domain/workspaceBundle"
    const { loadWorkspaceDoc: load } = storage
    const open = () => transaction["loadWorkspaceDoc"]()
    const freeze = () => app.withWorkspaceDoc(workspaceId, callback)
  `);
  const history = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    import * as am from "@automerge/automerge/slim"
    const allSinceGenesis = am.getChangesMetaSince(doc, [genesis])
  `);
  deepEqual(calls.map(({ operation }) => operation), ["readWorkspaceBundleV2", "workspace-document-worker-bypass",
    "loadWorkspaceDoc", "loadWorkspaceDoc", "withWorkspaceDoc"]);
  deepEqual(history.map(({ operation }) => operation), ["getChangesMetaSince"]);
});

test("Vue scripts, dynamic namespace imports and reexports cannot introduce a bypass", () => {
  const vue = findBulkAutomergeOperations("src/components/Example.vue", `
    <script setup lang="ts">
    import * as am from "@automerge/automerge/slim"
    const result = am.load(bytes)
    </script><template><div>Example</div></template>
  `);
  const bypasses = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    const am = await import("@automerge/automerge/slim")
    export { load as decode } from "@automerge/automerge/slim"
  `);
  deepEqual(vue.map(({ operation }) => operation), ["load"]);
  deepEqual(bypasses.map(({ operation }) => operation), ["namespace-import", "load"]);
});

test("TypeScript generics before a load do not hide the rest of the module", () => {
  const operations = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    import { load } from "@automerge/automerge/slim"
    const identity = <T>(value: T) => value
    export const decode = (bytes: Uint8Array) => load(bytes)
  `);
  deepEqual(operations.map(({ operation }) => operation), ["load"]);
});

test("headless-only calls pass while browser and unrestricted calls fail", () => {
  const operations = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    import { load } from "@automerge/automerge/slim"
    if (typeof window === "undefined") load(testBytes)
    if (typeof window !== "undefined") load(browserBytes)
    load(unrestrictedBytes)
  `);
  deepEqual(operations.map(({ operation, line }) => [operation, line]), [["load", 4], ["load", 5]]);
});

test("the bundle and recovery worker implementations cannot be imported from the browser under an alias", () => {
  const browser = findWorkerBypasses("src/app/newHelper.ts", `
    import type { WorkspaceExportSummary } from "../domain/workspaceBundle"
    import * as bundles from "../domain/workspaceBundle"
    const zip = () => import("../sync/workspaceBundleWorkerOperations")
    const recover = () => import("../sync/workspaceRecoveryWorkerOperations")
    const send = () => import("../sync/workspaceDocumentWorkerClient")
  `);
  const worker = findWorkerBypasses("src/sync/workspaceBundleWorkerOperations.ts", `
    import { buildWorkspaceBundle } from "../domain/workspaceBundle"
  `);
  deepEqual(browser.map(({ operation }) => operation), ["workspace-document-worker-bypass",
    "workspace-document-worker-bypass", "workspace-document-worker-bypass"]);
  deepEqual(worker, []);
});
