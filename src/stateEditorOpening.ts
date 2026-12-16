import * as Automerge from "@automerge/automerge/slim"
import type { Context } from "@opentelemetry/api"
import { captureIdentityProfile, type LocalProfile } from "./domain/identity"
import { validateWorkspaceDoc, type WorkspaceDocumentV2 } from "./domain/model"
import { createWorkspaceDoc } from "./domain/seeds"
import { readLocal, writeLocal } from "./localDb"
import { registerWorkspaceInCurrentRoot } from "./statePersonalRoot"
import type { WorkspaceView } from "./stateProjection"
import { checkStorageFailureHook, WorkspaceRevisionConflict, type WorkspaceStorage } from "./storage"
import type { StorageReadTrace } from "./storageReadTrace"
import { stateRuntime } from "./stateContext"
import { assertClientReleaseWritable } from "./release/releaseCompatibility"
import { diagnoseStartupStep } from "./sync/startupDiagnostics"
import type { WorkspaceGenesisSource } from "./sync/workspaceGenesis"
import { requestWebLock } from "./webLock"
import { trackEditorDocument } from "./workspaceEditorDocument"

type OpenedWorkspaceEditor = { doc: Automerge.Doc<WorkspaceDocumentV2>; view?: WorkspaceView; valid: boolean; operationCount: number }

export async function loadInitialWorkspace(
  storage: WorkspaceStorage,
  profile: LocalProfile,
  diagnosticContext?: Context,
): Promise<OpenedWorkspaceEditor> {
  const initialId = await activeWorkspaceId();
  const loaded = await loadPreferredWorkspace(storage, initialId, diagnosticContext);
  if (loaded) return loaded;
  const opened = await initializeFirstWorkspace(
    storage,
    profile, diagnosticContext,
  );
  if (!opened) throw new Error("Workspace initialization failed");
  return opened;
}

async function activeWorkspaceId(): Promise<string> {
  return await readLocal("tincanban.active_workspace_id") ?? "default";
}

export async function openWorkspaceEditor(workspaceId: string, storage: WorkspaceStorage, diagnosticContext?: Context): Promise<OpenedWorkspaceEditor | null> {
  const trace: StorageReadTrace = (stage, read, detail) =>
    diagnoseStartupStep(`initial-workspace-${stage}`, read, { ...detail, workspaceId }, diagnosticContext)
  if (typeof window === "undefined") {
    const saved = await storage.loadWorkspaceDoc(workspaceId, undefined, trace)
    return saved ? nativeEditor(saved.doc) : null
  }
  const { readWorkspaceEditorSnapshotInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await trace("editor-projection-worker", () => readWorkspaceEditorSnapshotInWorker(workspaceId), { workspaceId })
    if (!saved) return null
    if (saved.document.id !== workspaceId) throw new Error("Saved board does not match the selected workspace")
    if (!await storage.matchesEditorProjection(workspaceId, saved.revision, saved.heads)) continue
    return { doc: trackEditorDocument(saved.document, saved.heads, saved.operationCount), view: saved.view,
      valid: saved.valid, operationCount: saved.operationCount }
  }
  throw new WorkspaceRevisionConflict()
}

function nativeEditor(doc: Automerge.Doc<WorkspaceDocumentV2>): OpenedWorkspaceEditor {
  return { doc, valid: validateWorkspaceDoc(doc).ok, operationCount: Automerge.stats(doc).numOps }
}

export async function createWorkspaceEditor(workspaceId: string, source: WorkspaceGenesisSource, profile: LocalProfile,
  storage: WorkspaceStorage): Promise<OpenedWorkspaceEditor> {
  if (typeof window === "undefined") {
    const { persistWorkspaceGenesis } = await import("./sync/workspaceGenesis")
    return nativeEditor(await persistWorkspaceGenesis(workspaceId, source, profile, storage))
  }
  const { createWorkspaceInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  const ensureCurrent = (writing: boolean) => {
    if (stateRuntime.currentProfile !== profile) throw new Error("Identity changed during board creation")
    assertClientReleaseWritable("scope-genesis")
    if (writing) checkStorageFailureHook()
  }
  const saved = await createWorkspaceInWorker({ workspaceId, source, profile: captureIdentityProfile(profile) }, ensureCurrent)
    .catch(async error => {
      // The worker may stop after publishing the revision but before replying.
      ensureCurrent(false)
      if (!await storage.readWorkspaceRevision(workspaceId)) throw error
      const retained = await openWorkspaceEditor(workspaceId, storage)
      if (!retained) throw error
      return retained
    })
  ensureCurrent(false)
  if ("doc" in saved) return saved
  if (workspaceId !== saved.document.id || !await storage.matchesEditorProjection(workspaceId, saved.revision, saved.heads)) {
    throw new WorkspaceRevisionConflict()
  }
  return { doc: trackEditorDocument(saved.document, saved.heads, saved.operationCount), view: saved.view,
    valid: saved.valid, operationCount: saved.operationCount }
}

async function loadPreferredWorkspace(
  storage: WorkspaceStorage,
  initialId: string,
  diagnosticContext?: Context,
) {
  const root = await storage.loadPersonalRoot();
  const entitledIds = root
    ? new Set(Object.values(root.workspaces ?? {}).filter(reference => !reference.forgotten).map(reference => reference.workspaceId))
    : undefined;
  const preferred = !entitledIds || entitledIds.has(initialId)
    ? await openWorkspaceEditor(initialId, storage, diagnosticContext)
    : null;
  if (preferred && !preferred.doc.archivedAt) return preferred;
  const fallback = initialId === "default" || (entitledIds && !entitledIds.has("default"))
    ? null : await openWorkspaceEditor("default", storage, diagnosticContext);
  return fallback && !fallback.doc.archivedAt ? fallback : null;
}

async function initializeFirstWorkspace(
  storage: WorkspaceStorage,
  profile: LocalProfile,
  diagnosticContext?: Context,
): Promise<OpenedWorkspaceEditor | null> {
  const initialize = async (): Promise<OpenedWorkspaceEditor | null> => {
    const catalogRoot = await storage.loadPersonalRoot();
    const entitledIds = catalogRoot
      ? new Set(Object.values(catalogRoot.workspaces ?? {}).filter(reference => !reference.forgotten).map(reference => reference.workspaceId))
      : undefined;
    const existing = (await storage.listWorkspaces()).filter(workspace => !entitledIds || entitledIds.has(workspace.id));
    const first = existing[0];
    if (first) return openWorkspaceEditor(first.id, storage, diagnosticContext);
    const workspaceId = crypto.randomUUID();
    const opened = await createWorkspaceEditor(workspaceId, {
      kind: "new", document: createWorkspaceDoc(workspaceId, "Untitled", profile.identity.personId, "blank"),
    }, profile, storage)
    try {
      await registerWorkspaceInCurrentRoot(storage, profile, workspaceId, "genesis");
      await writeLocal("tincanban.active_workspace_id", workspaceId);
      return opened
    } catch (error) {
      if (Automerge.isAutomerge(opened.doc)) Automerge.free(opened.doc)
      throw error
    }
  };
  return typeof navigator !== "undefined" && navigator.locks
    ? requestWebLock("tincanban-first-workspace", initialize)
    : initialize();
}
