import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { stateRuntime } from "./stateContext"
import { refreshCausalReview, refreshAvailableWorkspaces } from "./statePersistence"
import { addWorkspaceToPersonalRoot, requireProfile, switchWorkspace } from "./stateWorkspaceActions"
import { defaultStorage, type WorkspaceStorage } from "./storage"
import { WorkspaceUnavailableError } from "./workspaceAvailability"
import { effectiveWorkspaceOwner } from "./runtime/changeAuthorization"
import { summarizeWorkspaceDocument } from "./runtime/workspaceDocumentSummary"
import { workspaceEditorHeads } from "./workspaceEditorDocument"

export function createSyncActions() {
  return {
    readWorkspaceDoc,
    readWorkspaceOwner,
    readWorkspaceSummary,
    withWorkspaceDoc,
    readWorkspaceHeads,
    readWorkspaceBytes,
    recordVerifiedOwnerWorkspace,
    switchWorkspace: switchWorkspaceWithAdmission,
    subscribeLocalChanges,
  };
}

async function switchWorkspaceWithAdmission(id: string, storage = defaultStorage): Promise<void> {
  await switchWorkspace(id, storage)
  await refreshCausalReview(storage, id)
  await refreshAvailableWorkspaces(storage)
}

async function readWorkspaceDoc(
  id: string,
  storage = defaultStorage,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  return (await readWorkspaceDocLease(id, storage)).doc;
}

async function readWorkspaceOwner(id: string, storage = defaultStorage): Promise<string | undefined> {
  const owner = await effectiveWorkspaceOwner(id, "")
  if (owner) return owner
  const active = stateRuntime.activeDoc
  return active?.id === id ? active.ownerPersonId : storage.readWorkspaceOwner(id)
}

async function readWorkspaceDocLease(id: string, storage: WorkspaceStorage = defaultStorage): Promise<{
  doc: Automerge.Doc<WorkspaceDocumentV2>; owned: boolean
}> {
  const active = stateRuntime.activeDoc?.id === id ? stateRuntime.activeDoc : null;
  if (active) return { doc: active, owned: false };
  if (typeof window === "undefined") {
    const saved = await storage.loadWorkspaceDoc(id)
    if (!saved) throw new WorkspaceUnavailableError()
    return { doc: saved.doc, owned: true }
  }
  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  const loaded = await openWorkspaceEditor(id, storage);
  if (!loaded) throw new WorkspaceUnavailableError();
  return { doc: loaded.doc, owned: true };
}

/** Read within the lease: native documents must not escape the callback. Active documents remain borrowed. */
async function withWorkspaceDoc<T>(id: string, read: (doc: Automerge.Doc<WorkspaceDocumentV2>) => T | Promise<T>,
  storage = defaultStorage): Promise<T> {
  const lease = await readWorkspaceDocLease(id, storage)
  try { return await read(lease.doc) }
  finally { if (lease.owned && Automerge.isAutomerge(lease.doc)) Automerge.free(lease.doc) }
}

async function readWorkspaceSummary(id: string,
  { storage = defaultStorage, classifyDefault = false }: { storage?: WorkspaceStorage; classifyDefault?: boolean } = {}) {
  const active = stateRuntime.activeDoc
  if (active?.id === id && !classifyDefault) return summarizeWorkspaceDocument(active, workspaceEditorHeads(active))
  if (typeof window === "undefined") {
    const classify = classifyDefault ? (await import("./domain/localBoardOwnership")).isEmptyDefaultBoard : undefined
    const lease = await readWorkspaceDocLease(id, storage)
    try {
      const summary = summarizeWorkspaceDocument(lease.doc, Automerge.getHeads(lease.doc))
      if (classify) summary.emptyDefault = classify(lease.doc)
      return summary
    }
    finally { if (lease.owned) Automerge.free(lease.doc) }
  }
  const { readStoredWorkspaceSummary } = await import("./runtime/workspaceDocumentWorkerClient")
  const summary = await readStoredWorkspaceSummary(id, classifyDefault)
  if (!summary) throw new WorkspaceUnavailableError()
  return summary
}

async function readWorkspaceHeads(id: string): Promise<string[]> {
  const active = stateRuntime.activeDoc
  if (active?.id === id) return workspaceEditorHeads(active)
  return (await readWorkspaceSummary(id)).heads
}

async function recordVerifiedOwnerWorkspace(id: string, storage = defaultStorage): Promise<void> {
  const profile = await requireProfile()
  const summary = await readWorkspaceSummary(id, { storage })
  if (summary.id !== id || summary.ownerPersonId !== profile.identity.personId) {
    throw new Error("Only a workspace owned by this identity can be added from an owner offer.")
  }
  await addWorkspaceToPersonalRoot(id, "import", storage)
  await refreshAvailableWorkspaces(storage)
}

async function readWorkspaceBytes(
  id: string,
  storage = defaultStorage,
): Promise<Uint8Array> {
  if (typeof window === "undefined") {
    const lease = await readWorkspaceDocLease(id, storage)
    try { return Automerge.save(lease.doc) }
    finally { if (lease.owned) Automerge.free(lease.doc) }
  }
  const { readWorkspaceBytesInWorker } = await import("./runtime/workspaceDocumentWorkerClient")
  const bytes = await readWorkspaceBytesInWorker(id)
  if (bytes) return bytes
  throw new WorkspaceUnavailableError()
}

function subscribeLocalChanges(listener: (workspaceId?: string) => void): () => void {
  stateRuntime.localChangeListeners.add(listener);
  return () => stateRuntime.localChangeListeners.delete(listener);
}
