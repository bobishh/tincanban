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
    const readBoard = () => app.withWorkspaceDoc(workspaceId, callback)
  `);
  const history = findBulkAutomergeOperations("src/sync/newHelper.ts", `
    import * as am from "@automerge/automerge/slim"
    const allSinceGenesis = am.getChangesMetaSince(doc, [genesis])
  `);
  deepEqual(calls.map(({ operation }) => operation), ["readWorkspaceBundleV2", "workspace-document-worker-bypass",
    "loadWorkspaceDoc", "loadWorkspaceDoc"]);
  deepEqual(history.map(({ operation }) => operation), ["getChangesMetaSince"]);
});

test("full causal evidence cannot be read from browser code through a storage helper", () => {
  const source = `
    function helper(id) { return storage.loadCausalEvidence(id) }
    const coldSnapshot = () => storage["loadCausalBytes"](id)
    const assemble = () => materializeDeltaWorkspace(rows)
    import { materializeDeltaWorkspace } from "./workspaceDeltaJournal"
    const { "loadCausalEvidence": read } = transaction
    const { ["loadCausalBytes"]: readBytes } = storage
    async function readReview(id) {
      if (typeof window === "undefined") return storage.loadCausalEvidence(id)
      return readCausalReviewInWorker(id)
    }
    const hint = () => storage.readCausalReviewHint(id)
    type Evidence = Awaited<ReturnType<Storage["loadCausalEvidence"]>>
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ owner, operation }) => [owner, operation]), [
    ["helper", "loadCausalEvidence"], ["coldSnapshot", "loadCausalBytes"], ["<module>", "materializeDeltaWorkspace"],
    ["<module>", "loadCausalEvidence"], ["<module>", "loadCausalBytes"],
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("archive coverage callers must go through the document worker", () => {
  const source = `
    import type { ArchivedStorageCoverageRequest } from "./archivedSnapshotCoverage"
    import { isArchivedStorageSnapshot } from "./archivedSnapshotCoverage"
    const bypass = async () => (await import("./archivedSnapshotCoverageWorkerOperation")).verifyArchivedStorageCoverage(request)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "verifyArchivedStorageCoverage", "workspace-document-worker-bypass",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("background archive eligibility and pressure checks cannot import a browser-thread implementation", () => {
  const source = `
    async function check() {
      if (typeof window === "undefined") {
        const { checkStoredHistoryCheckpoint } = await import("./historyCheckpointVerification")
        return checkStoredHistoryCheckpoint(request)
      }
      const { checkStoredHistoryPressure: run } = await import("./historyCheckpointVerification")
      return run(request)
    }
  `;
  deepEqual(findWorkerBypasses("src/sync/peerHistoryArchiveClient.ts", source).map(({ operation }) => operation), [
    "checkStoredHistoryPressure", "workspace-document-worker-bypass",
  ]);
  deepEqual(findWorkerBypasses("src/sync/peerHistoryArchiveWorker.ts", source), []);
});

test("Rusty publication cannot build the history backup on the browser thread", () => {
  const source = `
    import { storeWorkspaceHistoryLineage as build } from "./peerHistoryStorage"
    const bypass = () => import("./peerHistoryBackupWorkerOperation")
    const okay = () => publishRustyHistoryBackup(source, storage)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "storeWorkspaceHistoryLineage", "workspace-document-worker-bypass",
  ]);
});

test("outgoing history snapshots require a worker even when called through an alias", () => {
  const source = `
    import { readOwnerHistorySnapshot as load } from "./receivedHistoryBaselineRepository"
    const backup = () => import("./peerHistoryBackupWorkerOperation").then(({ prepareRustyHistorySnapshot }) => prepareRustyHistorySnapshot(request))
    const okay = () => readRustyHistorySnapshotInWorker(source, storage)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "readOwnerHistorySnapshot", "workspace-document-worker-bypass", "prepareRustyHistorySnapshot",
  ]);
});

test("receiving a Rusty history baseline cannot bypass the worker client", () => {
  const source = `
    import type { RustyHistoryReceiveSource } from "./rustyHistoryReceiveWorkerOperation"
    export { receiveStoredRustyHistory as receive } from "./rustyHistoryReceiveWorkerOperation"
    const bypass = () => import("./rustyHistoryReceiveWorkerOperation").then(({ receiveStoredRustyHistory: run }) => run(request))
    import { receiveRustyHistoryInWorker } from "./peerHistoryArchiveClient"
    const okay = () => receiveRustyHistoryInWorker(source, storage)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "receiveStoredRustyHistory", "workspace-document-worker-bypass", "workspace-document-worker-bypass", "receiveStoredRustyHistory",
  ]);
  deepEqual(findWorkerBypasses("src/sync/peerHistoryArchiveWorker.ts", source), []);
});

test("preparing offline Rusty history cannot reopen the signed baseline from the browser", () => {
  const source = `
    const bypass = () => import("./historyBaselineStartup").then(({ readOfflineRustyHistory: read }) => read(config, guard))
    import { retainHistoryForReplicaDisconnect } from "./peerHistoryArchiveClient"
    const okay = () => retainHistoryForReplicaDisconnect(config, personId, guard)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), ["readOfflineRustyHistory"]);
  deepEqual(findWorkerBypasses("src/sync/peerHistoryArchiveWorker.ts", source), []);
});

test("locally archiving history keeps full archive persistence behind the worker", () => {
  const source = `
    export { retainLocalPeerHistoryArchive as persist } from "./workspacePeerHistoryRecoveryObjects"
    import { archivePeerHistoryInWorker } from "./peerHistoryArchiveClient"
    const okay = () => archivePeerHistoryInWorker(request, host)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), ["retainLocalPeerHistoryArchive"]);
  deepEqual(findWorkerBypasses("src/sync/peerHistoryArchiveWorker.ts", source), []);
});

test("preflight cannot instantiate its saved-board reader from a browser wrapper", () => {
  const source = `
    import type { IncomingWorkspacePreflight } from "./workspaceIncomingAdmission"
    const check = () => import("./workspaceIncomingAdmission").then(({ checkStoredIncomingWorkspace: run }) => run(request))
    const okay = () => preflightIncomingWorkspaceInWorker(id, bytes, authorization, profile)
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "checkStoredIncomingWorkspace",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("incoming writes cannot call the workspace commit implementation through a browser barrel", () => {
  const source = `
    export { commitStoredIncomingWorkspace as receive } from "./workspaceIncomingCommit"
    const okay = () => commitIncomingWorkspaceInWorker(request, guard)
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "commitStoredIncomingWorkspace", "workspace-document-worker-bypass",
  ]);
});

test("fallback local writes cannot prepare or commit full history through browser helpers", () => {
  const source = `
    export { prepareLocalSnapshot } from "./workspaceLocalCommit"
    const bypass = () => import("./workspaceLocalCommit").then(({ prepareLocalSnapshot: run }) => run(base, edited, input, history, proof, evidence))
    import { executeWorkspaceCommandInWorker } from "./workspaceDocumentWorkerClient"
    async function headless() {
      if (typeof window === "undefined") return (await import("./workspaceLocalCommit")).prepareLocalSnapshot(base, edited, input, history, proof, evidence)
    }
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "prepareLocalSnapshot", "workspace-document-worker-bypass", "workspace-document-worker-bypass", "prepareLocalSnapshot",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("delta recovery requires a worker even when called through an alias or storage adapter", () => {
  const source = `
    export { readStoredRetainedDeltaBase } from "./workspaceDeltaAdmissionOperation"
    const bypass = () => transaction["readDeltaWorkspace"]()
    import { readRetainedDeltaBaseInWorker } from "./workspaceDocumentWorkerClient"
    async function headless() {
      if (typeof window === "undefined") return (await import("./workspaceDeltaAdmissionOperation")).reassembleRetainedDeltaBase(request, read)
    }
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "readStoredRetainedDeltaBase", "workspace-document-worker-bypass", "readDeltaWorkspace",
  ]);
});

test("startup classification cannot read or replay stored history through a browser barrel", () => {
  const source = `
    export * from "./workspaceStartupAdmission"
    const bypass = () => import("./workspaceStartupAdmission").then(({ reclassifyWorkspaceInStorage }) => reclassifyWorkspaceInStorage(request))
    import { reclassifyStoredWorkspaceInWorker } from "./workspaceDocumentWorkerClient"
    async function headless() {
      if (typeof window === "undefined") return (await import("./workspaceStartupAdmission")).reclassifyNativeWorkspace(id, storage, profile, options)
    }
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "reclassifyWorkspaceInStorage",
  ]);
});

test("archive reader stays in the archive worker through lazy imports and barrels", () => {
  const source = `
    export * from "./historyArchiveReader"
    const bypass = () => import("./historyArchiveReader").then(({ createHistoryArchiveReader }) => createHistoryArchiveReader(input))
    import type { createHistoryArchiveReader } from "./historyArchiveReader"
    import { createArchivedHistoryWorkerClient } from "./workspaceArchivedHistoryClient"
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "createHistoryArchiveReader",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceArchivedHistoryWorker.ts", source), []);
});

test("the browser may request a peer receive ticket but cannot verify or activate a Native basis locally", () => {
  const source = `
    export * from "./browserPeerHistoryBaselineReceive"
    const bypass = () => import("./peerHistoryReceiveWorkerOperation").then(({ runPeerHistoryReceive }) => runPeerHistoryReceive(input))
    import { receivePeerHistoryInWorker } from "./workspaceDocumentWorkerClient"
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "runPeerHistoryReceive",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("the browser may submit a local command through the client but cannot import the Native executor", () => {
  const source = `
    export * from "./workspaceCommandWorkerOperation"
    const bypass = () => import("./workspaceCommandWorkerOperation").then(({ executeStoredWorkspaceCommand }) => executeStoredWorkspaceCommand(request))
    import { commitWorkspaceWrite as review } from "../stateLocalChangePersistence"
    if (typeof window === "undefined") {
      const { commitWorkspaceWrite } = await import("../stateLocalChangePersistence")
      await commitWorkspaceWrite(doc, write, profile, transaction)
    }
    import { executeWorkspaceCommandInWorker } from "./workspaceDocumentWorkerClient"
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "executeStoredWorkspaceCommand",
    "commitWorkspaceWrite", "workspace-document-worker-bypass",
  ]);
  deepEqual(findWorkerBypasses("src/sync/workspaceDocumentWorker.ts", source), []);
});

test("cold browser reads cannot bypass the saved projection worker", () => {
  const source = `
    const bypass = () => storage.loadColdNativeDocument(id)
    const direct = () => import("./workspaceDocumentWorker")
    const checked = () => readWorkspaceEditorSnapshotInWorker(id)
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "loadColdNativeDocument", "workspace-document-worker-bypass",
  ]);
});

test("board creation and copying require the worker client", () => {
  const source = `
    export { persistWorkspaceGenesis as copyBoard } from "./workspaceGenesis"
    const bypass = () => import("./domain/forkWorkspaceDocument").then(({ forkWorkspaceDocumentV2: fork }) => fork(doc, id, owner))
    import { createWorkspaceInWorker } from "./workspaceDocumentWorkerClient"
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "persistWorkspaceGenesis", "workspace-document-worker-bypass",
    "workspace-document-worker-bypass", "forkWorkspaceDocumentV2",
  ]);
});

test("full workspace proof preparation cannot execute in browser WASM", () => {
  const source = `
    async function bypass(runtime, bytes, proofs) {
      const { authorizationExport: prepare } = runtime.state
      return prepare(bytes, proofs)
    }
    const open = runtime.createMeshScopeRuntime
    import { exportBackgroundWorkspaceProofs, createBackgroundMeshScope } from "./meshScopeClient"
    if (typeof window === "undefined") runtime.createMeshScopeRuntime(workspaceId, secret)
  `;
  deepEqual(findWorkerBypasses("src/sync/newHelper.ts", source).map(({ operation }) => operation), [
    "authorizationExport", "createMeshScopeRuntime",
  ]);
});

test("enrollment may start its worker but cannot open Identity history inside the window", () => {
  const source = `
    export * from "./identityPortalEnrollmentSession"
    const bypass = () => import("../sync/identityEnrollmentProfile").then(({ createIdentityEnrollmentProfileStore: open }) => open(profile))
    import { startIdentityProfileHost } from "./identityPortalEnrollment"
    const worker = new Worker(new URL("./identityPortalEnrollmentWorker.ts", import.meta.url), { type: "module" })
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "createIdentityEnrollmentProfileStore",
  ]);
});

test("archive metadata and publication ancestry cannot read the full saved history through a browser adapter", () => {
  const source = `
    export { readWorkspaceBasisSnapshot as archiveRow } from "./storageJournal"
    const bypass = storage => storage.readWorkspaceBasisSnapshot(id)
    import { includesWorkspaceHeads as ancestry, workspaceSourceCovers } from "./storageCatalog"
    if (typeof window === "undefined") storage.readWorkspaceBasisSnapshot(id)
  `;
  deepEqual(findWorkerBypasses("src/app/newHelper.ts", source).map(({ operation }) => operation), [
    "readWorkspaceBasisSnapshot", "readWorkspaceBasisSnapshot", "includesWorkspaceHeads",
  ]);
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

test("native backend differences and shared control-graph scans cannot bypass the worker", () => {
  const operations = findWorkerBypasses("src/sync/newHelper.ts", `
    import { openWorkspaceControlGraph as scan } from "@meta-uber/mesh-replication/open-workspace-history"
    export * from "@meta-uber/mesh-replication/open-workspace-history"
    async function headless() {
      if (typeof window === "undefined") return (await import("@meta-uber/mesh-replication/open-workspace-history")).openWorkspaceControlGraph(doc, evidence)
    }
    import { readStoredAccessControlGraph } from "./workspaceDocumentWorkerClient"
    const raw = getBackend(doc)
    const { getChangesAdded: difference } = raw
    const next = raw["getChangesAdded"](incoming)
    const size = raw.getChangeByHash(head)?.length
  `);
  deepEqual(operations.map(({ operation }) => operation), ["openWorkspaceControlGraph", "workspace-document-worker-bypass",
    "workspace-document-worker-bypass", "getChangesAdded", "getChangesAdded"]);
});

test("full workspace projections cannot spread through a new UI import", () => {
  const operations = findWorkerBypasses("src/components/Example.vue", `
    <script setup lang="ts">
    import { projectWorkspace as renderAll } from "../stateProjection"
    const renderLater = () => import("../stateProjection")
    </script><template><div>Example</div></template>
  `);
  deepEqual(operations.map(({ operation }) => operation), [
    "workspace-document-worker-bypass", "workspace-document-worker-bypass",
  ]);
});

test("the bundle, recovery and causal source implementations cannot be imported from the browser under an alias", () => {
  const browser = findWorkerBypasses("src/app/newHelper.ts", `
    import type { WorkspaceExportSummary } from "../domain/workspaceBundle"
    import * as bundles from "../domain/workspaceBundle"
    const zip = () => import("../sync/workspaceBundleWorkerOperations")
    const recover = () => import("../sync/workspaceRecoveryWorkerOperations")
    const ownerPlan = () => import("../sync/workspaceIdentityBoardPlan")
    const rawSource = () => import("../sync/workspaceCausalSource")
    import { exportHistoryRecoveryArchive as writeArchive } from "../sync/historyRecoveryArchive"
    import { createHistoryRecoveryFileWriter as createWriter } from "../sync/historyRecoveryFile"
    const send = () => import("../sync/workspaceDocumentWorkerClient")
  `);
  const worker = findWorkerBypasses("src/sync/workspaceBundleWorkerOperations.ts", `
    import { buildWorkspaceBundle } from "../domain/workspaceBundle"
  `);
  deepEqual(browser.map(({ operation }) => operation), ["workspace-document-worker-bypass",
    "workspace-document-worker-bypass", "workspace-document-worker-bypass", "workspace-document-worker-bypass",
    "workspace-document-worker-bypass", "exportHistoryRecoveryArchive", "createHistoryRecoveryFileWriter"]);
  deepEqual(worker, []);
});
