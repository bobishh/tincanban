import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "vue/compiler-sfc";
import ts from "typescript";

const automerge = /^@automerge\/automerge(?:\/|$)/;
const bulkApis = new Set(["load", "loadIncremental", "getAllChanges", "getHistory", "getChangesMetaSince", "getChangesSince",
  "getChanges", "getCommits", "topoHistoryTraversal", "merge", "save", "saveSince"]);
const legacyEntrypoints = new Set(["loadWorkspaceDoc", "createDeltaWorkspaceDocument",
  "loadColdNativeDocument", "loadJournalProjection", "loadAdmittedDocument", "loadCausalEvidence", "loadCausalBytes", "readWorkspaceBasisSnapshot",
  "readDeltaWorkspace", "ensureReceivedHistory", "materializeDeltaWorkspace", "activeHistoryDifference",
  "ensureHistoryProgressLocked", "deriveHistoryProgress",
  "computeWorkspaceAdmission", "computeWorkspaceDocumentAdmission",
  "readWorkspaceBundleV2", "exportWorkspaceBundleV2", "buildWorkspaceBundle", "createAllWorkspaceArchive"]);
const workerImplementations = new Set([
  "src/app/identityPortalEnrollmentSession.ts",
  "src/app/identityPortalEnrollmentWorker.ts",
  "src/domain/history.ts",
  "src/domain/workspaceBundle.ts",
  "src/sync/archivedSnapshotCoverageWorkerOperation.ts",
  "src/sync/historyCheckpointVerification.ts",
  "src/sync/historyRecoveryExportWorker.ts",
  "src/sync/identityEnrollmentProfile.ts",
  "src/sync/peerHistoryBackupWorkerOperation.ts",
  "src/sync/peerHistoryReceiveWorkerOperation.ts",
  "src/sync/rustyHistoryReceiveWorkerOperation.ts",
  "src/sync/workspaceCausalSource.ts",
  "src/sync/meshScopeDocument.ts",
  "src/sync/meshScopeWorker.ts",
  "src/sync/workspaceAdmissionWorker.ts",
  "src/sync/workspaceBasisAdmission.ts",
  "src/sync/workspaceBundleWorkerOperations.ts",
  "src/sync/workspaceCommandWorkerOperation.ts",
  "src/sync/workspaceDocumentInspection.ts",
  "src/sync/workspaceDocumentWorker.ts",
  "src/sync/workspaceEditorUpdate.ts",
  "src/sync/workspaceGenesis.ts",
  "src/sync/workspaceHistoryRecoveryAdmission.ts",
  "src/sync/workspaceIdentityBoardPlan.ts",
  "src/sync/workspaceIncomingCommit.ts",
  "src/sync/workspaceLocalCommit.ts",
  "src/sync/workspaceDeltaAdmissionOperation.ts",
  "src/sync/workspaceStartupAdmission.ts",
  "src/sync/workspaceReviewDismissal.ts",
  "src/sync/workspaceRecoveryWorkerOperations.ts",
  "src/sync/workspaceReviewProjection.ts",
]);
const controlGraphModule = "@meta-uber/mesh-replication/open-workspace-history";

function isAutomergeSource(node) {
  return node && ts.isStringLiteralLike(node) && automerge.test(node.text);
}

function runtimeModuleReference(node) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent)) {
    const clause = parent.importClause;
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    const bindings = clause.namedBindings;
    return !!clause.name || !bindings || !ts.isNamedImports(bindings) ||
      bindings.elements.some(entry => !entry.isTypeOnly);
  }
  if (ts.isExportDeclaration(parent)) return !parent.isTypeOnly;
  return ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(parent.expression) && parent.expression.text === "require"));
}

function parsedScripts(file, text) {
  const blocks = file.endsWith(".vue") ? vueScripts(file, text) : [{ content: text, offset: 0 }];
  return blocks.map(({ content, offset, kind }) => {
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, kind);
    if (source.parseDiagnostics.length) {
      const problem = source.parseDiagnostics[0];
      const { line } = source.getLineAndCharacterOfPosition(problem.start ?? 0);
      throw new Error(`${file}:${line + offset + 1}: ${ts.flattenDiagnosticMessageText(problem.messageText, " ")}`);
    }
    return { source, offset };
  });
}

function vueScripts(file, text) {
  const { descriptor, errors } = parse(text, { filename: file });
  if (errors.length) throw new Error(`${file}: ${errors[0]}`);
  const kinds = { ts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX, jsx: ts.ScriptKind.JSX };
  return [descriptor.script, descriptor.scriptSetup].filter(Boolean).map(block => ({
    content: block.content, offset: block.loc.start.line - 1,
    kind: kinds[block.lang] ?? ts.ScriptKind.JS,
  }));
}

function importedBindings(source) {
  const named = new Map(), namespaces = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !isAutomergeSource(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const entry of bindings.elements) if (!entry.isTypeOnly) {
        const name = (entry.propertyName ?? entry.name).text;
        if (bulkApis.has(name)) named.set(entry.name.text, name);
      }
    }
  }
  return { named, namespaces };
}

function enclosingOperation(node) {
  let binding;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) binding ??= parent.name.text;
    if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) && ts.isVariableDeclaration(parent.parent) &&
      ts.isIdentifier(parent.parent.name)) return parent.parent.name.text;
  }
  return binding ?? "<module>";
}

function runsOnlyWithoutWindow(node) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (!ts.isIfStatement(parent) || child !== parent.thenStatement) continue;
    const condition = parent.expression;
    if (ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isTypeOfExpression(condition.left) && ts.isIdentifier(condition.left.expression) &&
      condition.left.expression.text === "window" && ts.isStringLiteral(condition.right) && condition.right.text === "undefined") {
      return true;
    }
  }
  return false;
}

function operationAt(node, named, namespaces) {
  if (ts.isIdentifier(node) && named.has(node.text)) {
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return;
    return named.get(node.text);
  }
  if (ts.isIdentifier(node) && namespaces.has(node.text)) {
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)) return;
    return "namespace-escape";
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) {
    if (bulkApis.has(node.name.text)) return node.name.text;
  }
  if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) {
    if (!ts.isStringLiteralLike(node.argumentExpression)) return "computed-namespace-access";
    if (bulkApis.has(node.argumentExpression.text)) return node.argumentExpression.text;
  }
}

export function findBulkAutomergeOperations(file, text) {
  const result = [];
  for (const { source, offset } of parsedScripts(file, text)) {
    const { named, namespaces } = importedBindings(source);
    function report(node, operation) {
      if (runsOnlyWithoutWindow(node)) return;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      result.push({ file, owner: enclosingOperation(node), line: line + offset + 1, operation });
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && isAutomergeSource(node.moduleSpecifier)) {
        if (!node.exportClause || !ts.isNamedExports(node.exportClause)) report(node, "namespace-export");
        else for (const entry of node.exportClause.elements) {
          const name = (entry.propertyName ?? entry.name).text;
          if (!entry.isTypeOnly && bulkApis.has(name)) report(entry, name);
        }
        return;
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === "require") && isAutomergeSource(node.arguments[0])) {
        report(node, "namespace-import");
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer &&
        ts.isIdentifier(node.initializer) && namespaces.has(node.initializer.text)) {
        for (const binding of node.name.elements) {
          const key = binding.propertyName ?? binding.name;
          if (binding.dotDotDotToken || ts.isComputedPropertyName(key)) report(binding, "namespace-destructure");
          else if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && bulkApis.has(key.text)) report(binding, key.text);
        }
      }
      const operation = operationAt(node, named, namespaces);
      if (operation) report(node, operation);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return result;
}

export function findWorkerBypasses(file, text) {
  const allowed = file === "src/sync/workspaceDocumentWorker.ts" || file === "src/sync/workspaceDocumentWorkerClient.ts"
    || file === "src/sync/peerHistoryArchiveWorker.ts" || file === "src/sync/workspaceArchivedHistoryWorker.ts"
    || file === "src/sync/browserPeerHistoryBaselineReceive.ts" || file === "src/sync/peerHistoryReceiveWorkerOperation.ts"
    || file === "src/sync/rustyHistoryReceiveWorkerOperation.ts" || file === "src/sync/workspaceCommandWorkerOperation.ts"
    || file === "src/sync/workspaceEditorUpdate.ts"
    || file === "src/sync/workspaceDocumentInspection.ts" || file === "src/sync/workspaceReplicaEncoding.ts"
    || file === "src/sync/workspaceBundleWorkerOperations.ts" || file === "src/sync/workspaceRecoveryWorkerOperations.ts"
    || file === "src/product-replica/index.ts";
  if (allowed) return [];
  const blocked = new Set(["inspectWorkspaceDocument", "inspectWorkspaceSnapshotAccess", "decodeWorkspaceReplicaPayload", "mergeWorkspaceReplicaDelta",
    "prepareWorkspaceReplicaDelta", "readWorkspaceReplicaSnapshot", "encodeWorkspaceReplica", "fingerprintIncomingReplica",
    "createEntityHistoryProjection", "projectDocumentHistory", "projectEntityHistory",
    "projectCausalReview", "projectCausalReviewPatch", "resolvedReviewLinks", "materializeRawEvidence", "admitWorkspaceBasis",
    "admitWorkspaceHistoryRecovery", "inspectWorkspaceRecoveryFile", "readIdentityBoardOwnership", "persistReviewDismissal",
    "prepareLocalCausalSource", "prepareRemoteCausalSource", "readReplicaAutomationRoutes",
    "prepareAuthorizedWorkspace", "checkStoredIncomingWorkspace", "openWorkerHistoryBasis",
    "withStoredIncomingWorkspace", "persistPreparedIncomingWorkspace", "commitStoredIncomingWorkspace", "prepareLocalSnapshot",
    "openWorkspaceControlGraph", "getChangesAdded", "createHistoryArchiveReader", "createHistoryRecoveryFileWriter", "exportHistoryRecoveryArchive",
    "verifyArchivedStorageCoverage", "checkStoredHistoryCheckpoint", "checkStoredHistoryPressure",
    "prepareRustyHistoryBackup", "prepareRustyHistorySnapshot", "readOwnerHistorySnapshot", "readOfflineRustyHistory",
    "receiveStoredRustyHistory", "retainLocalPeerHistoryArchive", "storeWorkspaceHistoryLineage",
    "receivePeerBrowserHistoryBaseline", "activatePeerBrowserHistoryBaseline", "runPeerHistoryReceive", "borrowPeerHistoryReceive",
    "executeStoredWorkspaceCommand", "commitWorkspaceWrite", "commitAuthorizedCommand", "commitVerifiedWorkspaceMigration",
    "createMeshScopeRuntime", "authorizationExport", "assertScopeDocument", "includesWorkspaceHeads",
    "runIdentityEnrollment", "createIdentityEnrollmentProfileStore",
    "createWorkspaceEditorUpdate", "createWorkspaceEditorSnapshot", "createWorkspaceInStorage", "persistWorkspaceGenesis", "forkWorkspaceDocumentV2",
    "checkStoredDeltaAdmission", "readStoredRetainedDeltaBase", "reassembleRetainedDeltaBase", "validateSavedDeltaAdmission", "prepareDeltaBasis",
    "reclassifyNativeWorkspace", "reclassifyWorkspaceInStorage"]);
  const result = [];
  for (const { source, offset } of parsedScripts(file, text)) {
    function report(node, operation) {
      if (runsOnlyWithoutWindow(node)) return;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      result.push({ file, owner: enclosingOperation(node), line: line + offset + 1, operation });
    }
    function visit(node) {
      if (ts.isTypeNode(node)) return;
      if (ts.isStringLiteralLike(node) && (node.text === controlGraphModule || /\/(?:archivedSnapshotCoverageWorkerOperation|browserPeerHistoryBaselineReceive|historyArchiveReader|historyCheckpointVerification|identityEnrollmentProfile|identityPortalEnrollmentSession|identityPortalEnrollmentWorker|meshScopeDocument|peerHistoryBackupWorkerOperation|peerHistoryReceiveWorkerOperation|rustyHistoryReceiveWorkerOperation|stateLocalChangePersistence|stateProjection|workspaceArchivedHistoryWorker|workspaceCausalSource|workspaceCommandWorkerOperation|workspaceDocumentInspection|workspaceDocumentWorker|workspaceEditorUpdate|workspaceGenesis|workspaceReplicaEncoding|workspaceReviewProjection|workspaceReviewDismissal|workspaceBasisAdmission|workspaceBundleWorkerOperations|workspaceRecoveryWorkerOperations|workspaceHistoryRecoveryAdmission|workspaceIdentityBoardPlan|workspaceIncomingAdmission|workspaceIncomingCommit|workspaceLocalCommit|workspaceDeltaAdmissionOperation|workspaceStartupAdmission|domain\/(?:forkWorkspaceDocument|history|workspaceBundle|replicaAutomationRoutes))(?:\.ts)?$/.test(node.text)) &&
        runtimeModuleReference(node)) {
        report(node, "workspace-document-worker-bypass");
      }
      if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
        const name = (node.propertyName ?? node.name).text;
        if (blocked.has(name) || legacyEntrypoints.has(name)) report(node, name);
      }
      const property = ts.isPropertyAccessExpression(node) ? node.name.text :
        ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text :
        ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !(node.parent.parent.type && !node.parent.parent.initializer)
          ? bindingProperty(node) : undefined;
      if (property && (blocked.has(property) || legacyEntrypoints.has(property))) {
        report(node, property);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return result;
}

function bindingProperty(node) {
  const name = node.propertyName ?? node.name;
  if (ts.isComputedPropertyName(name)) return ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

function scan() {
  const files = readdirSync("src", { recursive: true }).filter(file => /\.(?:[cm]?[jt]sx?|vue)$/.test(file) &&
    !/(?:^vendor\/|\.(?:test|spec|d)\.[jt]sx?$)/.test(file));
  const operations = files.map(file => `src/${file}`).filter(file => !workerImplementations.has(file)).sort().flatMap(file => {
    const text = readFileSync(file, "utf8");
    const bulk = file === "src/product-replica/workspaceReplicaPayload.ts" ? [] : findBulkAutomergeOperations(file, text);
    return [...bulk, ...findWorkerBypasses(file, text)];
  });
  const byKey = new Map();
  for (const entry of operations) {
    const key = `${entry.file}:${entry.owner}:${entry.operation}`;
    const matches = byKey.get(key) ?? [];
    matches.push(entry);
    byKey.set(key, matches);
  }
  return byKey;
}

function check() {
  const found = scan();
  if (process.argv.includes("--inventory")) {
    process.stdout.write(JSON.stringify(Object.fromEntries([...found].map(([key, entries]) => [key, entries.length])), null, 2) + "\n");
    return;
  }
  const expected = JSON.parse(readFileSync(new URL("./main-thread-automerge-baseline.json", import.meta.url), "utf8"));
  const changed = [];
  for (const [key, entries] of found) if (entries.length > (expected[key] ?? 0)) {
    changed.push(...entries.map(entry => `${entry.file}:${entry.line}: ${entry.operation} in ${entry.owner} belongs in a Web Worker`));
  }
  for (const [key, count] of Object.entries(expected)) if ((found.get(key)?.length ?? 0) < count) {
    changed.push(`${key}: remove the resolved call from the Automerge baseline`);
  }
  if (changed.length) {
    process.stderr.write(changed.join("\n") + "\n");
    process.exitCode = 1;
  } else process.stdout.write(`Automerge main-thread check passed (${Object.keys(expected).length} existing call groups).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) check();
