import { recoverPendingIdentityDeviceActivation } from "./sync/identityDeviceActivationLoader"
import * as Automerge from "@automerge/automerge/slim";
import { initializeAutomerge } from "./crdt";
import {
  bootstrapIdentity,
  type LocalProfile,
} from "./domain/identity";
import { initializePersonalRootCatalog } from "./statePersonalRoot";
import type { WorkspaceDocumentV2 } from "./domain/model";
import type { Command } from "./domain/commands";
import {
  defaultStorage,
  type WorkspaceStorage,
  type WorkspaceTransactionContext,
} from "./storage";
import type { WorkspaceView } from "./stateProjection";
import { withWorkspaceMutation } from "./workspaceMutation";
import { stateRuntime } from "./stateContext";
import { loadReviewAction, refreshCausalReview } from "./stateCausalReviewLoader";
import { reclassifyStoredWorkspace } from "./stateCausalAdmission";
import { assertWorkspaceAdmissionReady, assertWorkspaceWritesAllowed, checkWorkspaceCommandAdmission } from "./stateWorkspaceWriteGuard";
import { clearPendingItemMoves } from "./pendingItemMoves";
import { startPendingWrite } from "./statePendingWrites";
import { diagnoseStartupStep, diagnoseStartupOperation } from "./sync/startupDiagnostics";
import type { Context } from "@opentelemetry/api";
import { prepareLocalDeltaAdmission } from "./stateDeltaAdmission";
import type { WorkspaceWrite } from "./stateLocalChangePersistence";

type ReadinessWaiter = {
  resolve: () => void;
  reject: (reason: unknown) => void;
};

const readinessWaiters = new Set<ReadinessWaiter>();

export function resetStateForTest(): void {
  stateRuntime.workspaceSelectionVersion++;
  stateRuntime.workspaceSelectionPending = null;
  stateRuntime.workspaceAdmissionChecks.clear();
  clearPendingItemMoves();
  stateRuntime.activeDoc = null;
  stateRuntime.currentProfile = null;
  stateRuntime.ready.value = false;
  stateRuntime.startupStage.value = "starting";
  stateRuntime.saveState.value = "idle";
  stateRuntime.pendingWrites = 0;
  stateRuntime.batchSaveFailed = false;
  stateRuntime.reconcilePromise = undefined;
  stateRuntime.reconcileRequested = false;
  stateRuntime.reconcileWorkspaceChanged = false;
  stateRuntime.reconcileWorkspaceIds.clear();
  stateRuntime.reconcileWorkspaceUnknown = false;
  clearWorkspaceProjection();
  stateRuntime.availableWorkspaces.value = [];
  stateRuntime.archivedWorkspaces.value = [];
  stateRuntime.causalReview.value = [];
  stateRuntime.causalReviewError.value = "";
  Object.assign(stateRuntime.activeWorkspaceMeta, {
    id: "",
    title: "Untitled",
    presetKey: "blank",
  });
  stateRuntime.docVersion.value += 1;
  stateRuntime.localChangeListeners.clear();
}

export async function updateReactiveState(
  doc: Automerge.Doc<WorkspaceDocumentV2>,
  view?: WorkspaceView,
): Promise<void> {
  if (!view) {
    if (typeof window === "undefined") {
      const { projectWorkspaceView } = await import("./stateProjection")
      view = projectWorkspaceView(doc)
    } else throw new Error("The workspace worker did not provide an editor view")
  }
  stateRuntime.activeDoc = doc;
  Object.assign(stateRuntime.activeWorkspaceMeta, view.meta);
  stateRuntime.docVersion.value += 1;
  replaceWorkspaceProjection(view.workspace);
}

export async function prepareLocalState(storage = defaultStorage, diagnosticContext?: Context): Promise<void> {
  const step = <T>(name: string, action: () => T | Promise<T>, detail: Record<string, unknown> = {}) =>
    diagnoseStartupStep(name, action, detail, diagnosticContext);
  try {
    stateRuntime.startupStage.value = "reading";
    console.info("[tincanban.startup] prepare", "automerge")
    await step("automerge-wasm", initializeAutomerge);
    console.info("[tincanban.startup] prepare", "identity")
    stateRuntime.currentProfile = await step("identity-load", bootstrapIdentity);
    const recoveryProfile = stateRuntime.currentProfile;
    console.info("[tincanban.startup] prepare", "workspace-recovery")
    await step("workspace-backup-recovery", async () => {
      const { resumeWorkspaceHistoryRecoveryProjection } = await import("./sync/workspaceHistoryRecoveryProjection");
      await resumeWorkspaceHistoryRecoveryProjection(recoveryProfile.identity.personId, () => {
        if (stateRuntime.currentProfile?.identity.personId !== recoveryProfile.identity.personId ||
          stateRuntime.currentProfile?.device.deviceId !== recoveryProfile.device.deviceId) {
          throw new Error("Identity changed during workspace recovery");
        }
      });
    });
    console.info("[tincanban.startup] prepare", "catalog")
    await refreshAvailableWorkspaces(storage);
  } catch (error) {
    rejectReadinessWaiters(error);
    throw error;
  }
}

export async function hydrate(storage = defaultStorage): Promise<void> {
  await prepareLocalState(storage);
  await hydratePreparedState(storage);
}

export async function hydratePreparedState(storage = defaultStorage, diagnosticContext?: Context): Promise<void> {
  const step = <T>(name: string, action: () => T | Promise<T>, detail: Record<string, unknown> = {}) =>
    diagnoseStartupStep(name, action, detail, diagnosticContext);
  try {
    const profile = stateRuntime.currentProfile;
    if (!profile) throw new Error("Local identity is unavailable");
    console.info("[tincanban.startup] hydrate", "workspace")
    const [opened] = await Promise.all([
      diagnoseStartupOperation("initial-workspace-load", async parent => {
        const { loadInitialWorkspace } = await import("./stateEditorOpening")
        return loadInitialWorkspace(storage, profile, parent)
      }, {}, diagnosticContext),
      typeof window === "undefined" ? undefined : import("./stateBrowserCommand"),
    ])
    // Publish only the saved projection, never the separate raw causal history.
    // Readiness stays false until local history checks finish.
    const { doc } = opened
    if (opened.valid) await step("workspace-preview", () => updateReactiveState(doc, opened.view), { workspaceId: doc.id });
    stateRuntime.startupStage.value = "history";
    const reclassified = await diagnoseStartupOperation("history-reclassification", parent => reclassifyStoredWorkspace(doc.id, storage, parent, doc), { workspaceId: doc.id, operationCount: opened.operationCount }, diagnosticContext);
    await step("workspace-projection", () => updateReactiveState(reclassified.doc ?? doc, reclassified.view ?? opened.view), { workspaceId: doc.id });
    await step("causal-review", () => refreshCausalReview(storage, doc.id), { workspaceId: doc.id });
    console.info("[tincanban.startup] hydrate", "personal-root")
    await step("personal-root-load", () => initializePersonalRootCatalog(storage, profile));
    await step("identity-device-recovery", () => recoverPendingIdentityDeviceActivation(profile.identity.personId, () => {
      if (stateRuntime.currentProfile?.identity.personId !== profile.identity.personId ||
        stateRuntime.currentProfile?.device.deviceId !== profile.device.deviceId) throw new Error("Identity changed during device-state recovery");
    }));
    if (import.meta.env.DEV) {
      const { applyInjectedFixture } = await import("./stateInjectedFixture")
      await applyInjectedFixture(updateReactiveState)
    }
    console.info("[tincanban.startup] hydrate", "catalog")
    await refreshAvailableWorkspaces(storage);
    stateRuntime.startupStage.value = "access";
    stateRuntime.ready.value = true;
    for (const waiter of readinessWaiters) waiter.resolve();
    readinessWaiters.clear();
  } catch (error) {
    rejectReadinessWaiters(error);
    throw error;
  }
}

export { refreshCausalReview };

function rejectReadinessWaiters(error: unknown): void {
  for (const waiter of readinessWaiters) waiter.reject(error);
  readinessWaiters.clear();
}

export function whenReady(): Promise<void> {
  if (stateRuntime.ready.value && stateRuntime.activeDoc) return Promise.resolve();
  return new Promise((resolve, reject) => {
    readinessWaiters.add({ resolve, reject });
  });
}

export async function commitAndPersist(
  command: Command,
  storage = defaultStorage,
  targetWorkspaceId?: string,
): Promise<void> {
  if (!stateRuntime.ready.value) throw new Error("Saved board is still being checked. Try again when checks finish.");
  const workspaceId = targetWorkspaceId ?? stateRuntime.activeDoc?.id;
  const profile = stateRuntime.currentProfile;
  if (!workspaceId || !profile) throw new Error("Workspace not hydrated");
  const admission = checkWorkspaceCommandAdmission(workspaceId, profile, targetWorkspaceId === undefined)
  if (admission) await admission
  const finishWrite = startPendingWrite(stateRuntime.activeDoc?.id === workspaceId ? stateRuntime.activeDoc : null, command);
  try {
    await persistWorkspaceWrite(workspaceId, { command }, profile, storage, targetWorkspaceId === undefined);
  } catch (error) {
    stateRuntime.batchSaveFailed = true;
    throw error;
  } finally {
    finishWrite();
  }
}

export async function persistAuthorizedCommand(
  doc: Automerge.Doc<WorkspaceDocumentV2>,
  command: Command,
  profile: LocalProfile,
  storage: WorkspaceStorage,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  if (typeof window === "undefined") {
    const { commitAuthorizedCommand } = await import("./stateLocalChangePersistence")
    assertWorkspaceAdmissionReady(doc.id)
    await prepareLocalDeltaAdmission(doc.id, storage, profile)
    return storage.withWorkspaceTransaction(doc.id, async transaction => {
      const stored = (await transaction.loadWorkspaceDoc())?.doc;
      const base = stored ? mergeWorkspaceDocuments(stored, doc) : doc;
      let result: Automerge.Doc<WorkspaceDocumentV2> | undefined
      try {
        result = await commitAuthorizedCommand(base, command, profile, transaction);
        return result;
      } finally {
        if (stored) Automerge.free(stored)
        if (stored && result !== base) Automerge.free(base)
      }
    });
  }
  throw new Error("Native workspace writes require a workspace worker")
}

export async function reviewCausalChange(changeHash: string, storage = defaultStorage): Promise<void> {
  const workspaceId = stateRuntime.activeDoc?.id
  const profile = stateRuntime.currentProfile
  if (!workspaceId || !profile) throw new Error("Workspace not hydrated")
  await persistWorkspaceWrite(workspaceId, { reviewChangeHash: changeHash }, profile, storage)
}

export async function dismissCausalChange(changeHash: string, storage = defaultStorage): Promise<void> {
  await (await requireReviewAction()).setCausalChangeDismissed(changeHash, true, storage)
}

export async function restoreCausalChange(changeHash: string, storage = defaultStorage): Promise<void> {
  await (await requireReviewAction()).setCausalChangeDismissed(changeHash, false, storage)
}

async function requireReviewAction() {
  const module = await loadReviewAction()
  if (!module) throw new Error("Workspace change review could not load. Reload to retry.")
  return module
}

export async function reconcile(storage = defaultStorage, workspaceChanged = false, changedWorkspaceId?: string): Promise<void> {
  if (!stateRuntime.ready.value || !stateRuntime.activeDoc)
    return;
  if (workspaceChanged) {
    stateRuntime.reconcileWorkspaceChanged = true;
    if (changedWorkspaceId) stateRuntime.reconcileWorkspaceIds.add(changedWorkspaceId);
    else stateRuntime.reconcileWorkspaceUnknown = true;
  }
  const pendingReconciliation: Promise<void> | undefined = stateRuntime.reconcilePromise
  if (pendingReconciliation) {
    stateRuntime.reconcileRequested = true;
    return pendingReconciliation;
  }
  const reconciliation: Promise<void> = (async (): Promise<void> => {
    do {
      stateRuntime.reconcileRequested = false;
      const workspaceChanged = stateRuntime.reconcileWorkspaceChanged;
      stateRuntime.reconcileWorkspaceChanged = false;
      const workspaceIds = new Set(stateRuntime.reconcileWorkspaceIds);
      stateRuntime.reconcileWorkspaceIds.clear();
      const workspaceUnknown = stateRuntime.reconcileWorkspaceUnknown;
      stateRuntime.reconcileWorkspaceUnknown = false;
      await reconcileWorkspace(storage, workspaceChanged, workspaceIds, workspaceUnknown);
    } while (stateRuntime.reconcileRequested);
  })().finally(() => {
    stateRuntime.reconcilePromise = undefined;
  });
  stateRuntime.reconcilePromise = reconciliation;
  return reconciliation;
}

export async function refreshAvailableWorkspaces(
  storage = defaultStorage,
): Promise<void> {
  const catalog = await storage.listWorkspaceCatalog();
  const root = await storage.loadPersonalRoot();
  const profile = stateRuntime.currentProfile;
  const entitled = root && profile?.identity.personId === root.identity.personId
    ? new Set(Object.values(root.workspaces ?? {}).filter(reference => !reference.forgotten).map(reference => reference.workspaceId))
    : root ? new Set<string>() : undefined;
  stateRuntime.availableWorkspaces.value = entitled
    ? catalog.available.filter(workspace => entitled.has(workspace.id))
    : catalog.available;
  stateRuntime.archivedWorkspaces.value = entitled
    ? catalog.archived.filter(workspace => entitled.has(workspace.id))
    : catalog.archived;
  const meta = stateRuntime.activeWorkspaceMeta;
  if (
    meta.id && !stateRuntime.activeDoc?.archivedAt && (!entitled || entitled.has(meta.id)) &&
    !stateRuntime.availableWorkspaces.value.some(
      (workspace) => workspace.id === meta.id,
    )
  ) {
    stateRuntime.availableWorkspaces.value.unshift({
      id: meta.id,
      title: meta.title,
      updatedAt: new Date().toISOString(),
    });
  }
}

function notifyLocalChanges(workspaceId?: string): void {
  for (const listener of stateRuntime.localChangeListeners) listener(workspaceId);
}

export async function publishCommittedWorkspace(
  id: string,
  doc: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  storage: WorkspaceStorage,
  view?: WorkspaceView,
): Promise<void> {
  if (stateRuntime.activeDoc?.id === id) {
    if (doc) await updateReactiveState(doc, view);
    await refreshCausalReview(storage, id);
  }
  await refreshAvailableWorkspaces(storage);
  stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId: id });
  notifyLocalChanges(id);
}

async function persistWorkspaceWrite(
  workspaceId: string,
  write: WorkspaceWrite,
  profile: LocalProfile,
  storage: WorkspaceStorage,
  followsSelection = true,
): Promise<void> {
  if (typeof window === "undefined") {
    const { commitWorkspaceWrite } = await import("./stateLocalChangePersistence")
    if ("command" in write) await prepareLocalDeltaAdmission(workspaceId, storage, profile)
    else await assertWorkspaceWritesAllowed(workspaceId)
    return storage.withWorkspaceTransaction(workspaceId, async transaction => {
      const borrowed = stateRuntime.activeDoc?.id === workspaceId ? stateRuntime.activeDoc : null;
      const base = await latestWorkspaceDocument(workspaceId, storage, transaction);
      let next: Automerge.Doc<WorkspaceDocumentV2> | undefined
      let retained: Automerge.Doc<WorkspaceDocumentV2> | undefined
      try {
        next = await commitWorkspaceWrite(base, write, profile, transaction);
        if (stateRuntime.activeDoc?.id === workspaceId) {
          retained = next
          await updateReactiveState(next);
          await refreshCausalReview(storage, workspaceId);
        }
        stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId });
        notifyLocalChanges(workspaceId);
      } finally {
        if (next && next !== borrowed && next !== retained && next !== base) Automerge.free(next)
        if (base !== borrowed && base !== retained) Automerge.free(base)
      }
    })
  } else {
    const { persistBrowserCommand } = await import("./stateBrowserCommand")
    return persistBrowserCommand(workspaceId, write, profile, storage, {
      publish: updateReactiveState, reconcile: () => reconcile(storage), notify: notifyLocalChanges,
    }, followsSelection)
  }
}

async function latestWorkspaceDocument(
  workspaceId: string,
  storage: WorkspaceStorage,
  transaction: WorkspaceTransactionContext,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  if (typeof window === "undefined") {
    const active = stateRuntime.activeDoc
    const local = active?.id === workspaceId && Automerge.isAutomerge(active) ? active : null
    const stored = (await transaction.loadWorkspaceDoc())?.doc ?? null;
    if (!local && !stored) throw new Error("Workspace not hydrated");
    try {
      const hasCausalEvidence = Boolean(stored && await storage.hasCausalEvidence(workspaceId));
      const selected = chooseLatestWorkspaceDocument(local, stored, hasCausalEvidence);
      if (stored && selected !== stored) Automerge.free(stored)
      return selected
    } catch (error) {
      if (stored) Automerge.free(stored)
      throw error
    }
  }
  throw new Error("Native workspace reads require a workspace worker")
}

function chooseLatestWorkspaceDocument(local: Automerge.Doc<WorkspaceDocumentV2> | null,
  stored: Automerge.Doc<WorkspaceDocumentV2> | null, hasCausalEvidence: boolean): Automerge.Doc<WorkspaceDocumentV2> {
  if (!local) return stored!
  if (!stored || hasCausalEvidence || Automerge.getHeads(local).sort().join() === Automerge.getHeads(stored).sort().join()) return stored ?? local
  return mergeWorkspaceDocuments(local, stored)
}

function mergeWorkspaceDocuments(left: Automerge.Doc<WorkspaceDocumentV2>, right: Automerge.Doc<WorkspaceDocumentV2>) {
  const leftCopy = Automerge.clone(left)
  const rightCopy = Automerge.clone(right)
  try {
    return Automerge.merge(leftCopy, rightCopy)
  } catch (error) {
    Automerge.free(leftCopy)
    throw error
  } finally {
    Automerge.free(rightCopy)
  }
}

async function reconcileWorkspace(storage: WorkspaceStorage, workspaceChanged = false,
  changedWorkspaceIds = new Set<string>(), workspaceUnknown = false): Promise<void> {
  const active = stateRuntime.activeDoc;
  if (!active) return;
  await refreshAvailableWorkspaces(storage);
  const activeChanged = await withWorkspaceMutation(active.id, async () => {
    const current = stateRuntime.activeDoc;
    if (current?.id !== active.id) return false;
    if (typeof window === "undefined") {
      const loaded = await storage.loadWorkspaceDoc(current.id, current);
      if (stateRuntime.activeDoc?.id !== current.id) return false;
      const changed = loaded && Automerge.getHeads(current).sort().join(",") !== loaded.heads.join(",");
      if (changed) await updateReactiveState(loaded.doc);
      await refreshCausalReview(storage, current.id);
      return Boolean(changed);
    }
    const { reconcileBrowserEditor } = await import("./stateBrowserCommand")
    return reconcileBrowserEditor(current, storage, updateReactiveState)
  });
  if (workspaceUnknown) {
    notifyLocalChanges();
    return;
  }
  const changedIds = new Set(changedWorkspaceIds);
  if (activeChanged) changedIds.add(active.id);
  for (const id of changedIds) notifyLocalChanges(id);
  if (workspaceChanged && changedIds.size === 0) notifyLocalChanges();
}

function clearWorkspaceProjection(): void {
  replaceWorkspaceProjection({ items: [], documents: [], templates: [], artifacts: [] })
}

function replaceWorkspaceProjection(
  projected: typeof stateRuntime.workspace,
): void {
  const workspace = stateRuntime.workspace;
  workspace.items.splice(0, workspace.items.length, ...projected.items);
  workspace.documents.splice(0, workspace.documents.length, ...projected.documents);
  workspace.templates.splice(0, workspace.templates.length, ...projected.templates);
  workspace.artifacts.splice(0, workspace.artifacts.length, ...projected.artifacts);
}

stateRuntime.storageChannel?.addEventListener("message", (event: MessageEvent<{ type?: unknown; workspaceId?: unknown }>) => {
  if (event.data?.type !== "workspace-persisted") return;
  void reconcile(defaultStorage, true,
    typeof event.data.workspaceId === "string" ? event.data.workspaceId : undefined);
});
if (typeof window !== "undefined") {
  window.addEventListener("focus", () => {
    void reconcile();
  });
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (!globalThis.document.hidden) void reconcile();
  });
}
