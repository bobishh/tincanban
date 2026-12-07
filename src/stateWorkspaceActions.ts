import { reclassifyStoredWorkspace, sameWorkspaceHeads, trackWorkspaceAdmission, waitForWorkspaceAdmission } from "./stateCausalAdmission"
import type { Preset } from "./domain/seeds"
import * as Automerge from "@automerge/automerge/slim";
import type { WorkspaceRole } from "./domain/permissions";
import { bootstrapIdentity, type LocalProfile } from "./domain/identity";
import { cloneJsonData } from "./domain/jsonData"
import { createWorkspaceDoc, type WorkspaceCreationDraft } from "./domain/seeds";
import type { WorkspaceDocumentV2 } from "./domain/model";
import { registerWorkspaceInRoot } from "./domain/personalRoot";
import { workspaceRole } from "./sync/changeAuthorization";
import { defaultStorage, type WorkspaceStorage } from "./storage";
import {
  commitAndPersist,
  persistAuthorizedCommand,
  refreshAvailableWorkspaces,
  updateReactiveState,
} from "./statePersistence";
import { stateRuntime } from "./stateContext";
import { writeLocal } from "./localDb";
import type { WorkspaceView } from "./stateProjection"
import type { Command } from "./domain/commands"
import type { WorkspaceGenesisSource } from "./sync/workspaceGenesis"
import { registerWorkspaceInCurrentRoot } from "./statePersonalRoot"

let selectionCommit = Promise.resolve()

export function createWorkspaceActions() {
  return {
    captureWorkspaceSelection: () => {
      const workspaceId = stateRuntime.activeWorkspaceMeta.id, version = stateRuntime.workspaceSelectionVersion
      const pending = stateRuntime.workspaceSelectionPending !== null
      return { isCurrent: () => !pending && stateRuntime.workspaceSelectionVersion === version && stateRuntime.activeWorkspaceMeta.id === workspaceId }
    },
    createWorkspaceAsync,
    importWorkspaceAsNew,
    switchWorkspace,
    getWorkspaceRole,
    renameWorkspaceAsync,
    archiveWorkspaceAsync,
    removeWorkspaceCopyAsync,
    restoreWorkspaceAsync,
  };
}

async function createWorkspaceAsync(
  title: string,
  presetKey: Preset,
  storage = defaultStorage,
  creationDraft?: WorkspaceCreationDraft,
) {
  return withWorkspaceSelection(async selectionVersion => {
    const profile = await requireProfile();
    const id = crypto.randomUUID();
    const cleanTitle = title.trim();
    if (creationDraft) {
      const { validateBoardSchemaDraft } = await import("./domain/schema")
      const validation = validateBoardSchemaDraft(creationDraft)
      if (!validation.valid) throw new Error(validation.errors[0]?.message ?? "Board configuration is invalid")
    }
    const initialDocument = creationDraft
      ? await import("./domain/workspaceCreation").then(({ createWorkspaceDocFromDraft }) => createWorkspaceDocFromDraft(id, cleanTitle, profile.identity.personId, presetKey, cloneJsonData(creationDraft)))
      : createWorkspaceDoc(id, cleanTitle, profile.identity.personId, presetKey)
    return createSelectedWorkspace(id, { kind: "new", document: initialDocument }, selectionVersion, profile, storage)
  })
}

async function importWorkspaceAsNew(
  source: WorkspaceDocumentV2,
  storage = defaultStorage,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  return withWorkspaceSelection(async selectionVersion => createSelectedWorkspace(crypto.randomUUID(),
    { kind: "copy", document: source }, selectionVersion, await requireProfile(), storage))
}

async function createSelectedWorkspace(id: string, source: WorkspaceGenesisSource, selectionVersion: number,
  profile: LocalProfile, storage: WorkspaceStorage) {
  const { createWorkspaceEditor } = await import("./stateEditorOpening")
  const { doc, view } = await createWorkspaceEditor(id, source, profile, storage)
  let retained = false
  try {
    await registerWorkspaceInCurrentRoot(storage, profile, doc.id, "genesis")
    await activateSelectedWorkspace(doc, selectionVersion, view)
    retained = true
    await refreshAvailableWorkspaces(storage)
    stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId: doc.id })
    return doc
  } finally { if (!retained && Automerge.isAutomerge(doc)) Automerge.free(doc) }
}

export async function switchWorkspace(
  workspaceId: string,
  storage = defaultStorage,
): Promise<void> {
  return withWorkspaceSelection(async selectionVersion => {
    const { openWorkspaceEditor } = await import("./stateEditorOpening")
    const loaded = await openWorkspaceEditor(workspaceId, storage);
    if (!loaded) return;
    const doc = loaded.doc;
    let transferred = false
    try {
      if (doc.archivedAt) return;
      let begin!: () => void
      const previewReady = new Promise<void>(resolve => { begin = resolve })
      const checking = previewReady.then(async () => {
        const checked = await reclassifyStoredWorkspace(workspaceId, storage, undefined, doc)
        if (!checked.present) throw new Error("Saved workspace is unavailable")
        if (!checked.doc) return
        if (selectionVersion === stateRuntime.workspaceSelectionVersion && !sameWorkspaceHeads(doc, checked.doc)) {
          await updateReactiveState(checked.doc, checked.view)
        } else if (Automerge.isAutomerge(checked.doc)) {
          Automerge.free(checked.doc)
        }
      })
      void trackWorkspaceAdmission(workspaceId, checking)
      try {
        transferred = await activateSelectedWorkspace(doc, selectionVersion, loaded.view)
      } finally { begin() }
      await checking
    } finally { if (!transferred && Automerge.isAutomerge(doc)) Automerge.free(doc) }
  })
}

async function withWorkspaceSelection<T>(operation: (version: number) => Promise<T>): Promise<T> {
  const version = ++stateRuntime.workspaceSelectionVersion
  stateRuntime.workspaceSelectionPending = version
  try { return await operation(version) }
  finally {
    if (stateRuntime.workspaceSelectionPending === version) stateRuntime.workspaceSelectionPending = null
  }
}

async function activateSelectedWorkspace(doc: Automerge.Doc<WorkspaceDocumentV2>, version: number, view?: WorkspaceView): Promise<boolean> {
  const activate = async () => {
    if (version !== stateRuntime.workspaceSelectionVersion) return false
    await saveActiveWorkspaceId(doc.id)
    if (version !== stateRuntime.workspaceSelectionVersion) return false
    await updateReactiveState(doc, view)
    return true
  }
  const result = selectionCommit.then(activate, activate)
  selectionCommit = result.then(() => undefined, () => undefined)
  return result
}

async function getWorkspaceRole(
  workspaceId: string,
  storage = defaultStorage,
): Promise<WorkspaceRole> {
  const profile = await requireProfile();
  await waitForWorkspaceAdmission(workspaceId)
  const active = stateRuntime.activeDoc
  if (active?.id === workspaceId) return workspaceRole(active, profile)
  if (typeof window === "undefined") {
    const loaded = await storage.loadWorkspaceDoc(workspaceId)
    if (!loaded) throw new Error("Workspace not found")
    try { return await workspaceRole(loaded.doc, profile) }
    finally { Automerge.free(loaded.doc) }
  }
  const { readStoredWorkspaceRole } = await import("./sync/workspaceDocumentWorkerClient")
  const role = await readStoredWorkspaceRole(workspaceId, profile)
  if (role === null) throw new Error("Workspace not found")
  return role
}

async function renameWorkspaceAsync(
  workspaceId: string,
  title: string,
  storage = defaultStorage,
): Promise<void> {
  const cleanTitle = title.trim();
  if (!cleanTitle) throw new Error("Workspace name is required");
  await persistWorkspaceSetting(workspaceId, { kind: "renameWorkspace", title: cleanTitle }, storage)
  await refreshAvailableWorkspaces(storage);
}

async function persistWorkspaceSetting(workspaceId: string, command: Command, storage: WorkspaceStorage): Promise<void> {
  if (typeof window === "undefined") {
    if (stateRuntime.activeDoc?.id !== workspaceId) {
      const saved = await storage.loadWorkspaceDoc(workspaceId)
      if (!saved) throw new Error("Workspace not found")
      try { await persistAuthorizedCommand(saved.doc, command, await requireProfile(), storage) }
      finally { Automerge.free(saved.doc) }
      return
    }
  }
  await commitAndPersist(command, storage, workspaceId)
}

async function archiveWorkspaceAsync(
  workspaceId: string,
  storage = defaultStorage,
): Promise<Automerge.Doc<WorkspaceDocumentV2> | undefined> {
  const wasActive = stateRuntime.activeDoc?.id === workspaceId;
  await persistWorkspaceSetting(workspaceId, { kind: "setWorkspaceArchived", archived: true }, storage)
  await refreshAvailableWorkspaces(storage);
  stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId });
  if (wasActive) return selectWorkspaceReplacement(storage);
}

async function removeWorkspaceCopyAsync(workspaceId: string, storage = defaultStorage): Promise<void> {
  const wasActive = stateRuntime.activeDoc?.id === workspaceId
  await storage.removeWorkspaceCopy(workspaceId)
  await refreshAvailableWorkspaces(storage)
  stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId })
  if (wasActive) await selectWorkspaceReplacement(storage)
}

async function restoreWorkspaceAsync(workspaceId: string, storage = defaultStorage): Promise<void> {
  await persistWorkspaceSetting(workspaceId, { kind: "setWorkspaceArchived", archived: false }, storage)
  await refreshAvailableWorkspaces(storage);
  stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId });
}

async function selectWorkspaceReplacement(
  storage: WorkspaceStorage,
): Promise<Automerge.Doc<WorkspaceDocumentV2> | undefined> {
  const replacement = stateRuntime.availableWorkspaces.value[0];
  if (replacement) {
    await switchWorkspace(replacement.id, storage);
    return undefined;
  }
  return createWorkspaceAsync("Untitled", "blank", storage);
}

export async function addWorkspaceToPersonalRoot(
  id: string,
  source: "genesis" | "import",
  storage: WorkspaceStorage,
): Promise<void> {
  const root = await storage.loadPersonalRoot();
  if (!root) return;
  await storage.updatePersonalRootForIdentity(root.identity.personId, current => {
    if (!current) return null;
    registerWorkspaceInRoot(current, id, id, source);
    return current;
  });
}

export async function requireProfile() {
  if (!stateRuntime.currentProfile)
    stateRuntime.currentProfile = await bootstrapIdentity();
  return stateRuntime.currentProfile;
}

async function saveActiveWorkspaceId(id: string): Promise<void> {
  await writeLocal("tincanban.active_workspace_id", id);
}
