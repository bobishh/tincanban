import type { Doc } from "@automerge/automerge/slim"
import { captureIdentityProfile, type LocalProfile } from "./domain/identity"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { assertClientReleaseWritable } from "./release/releaseCompatibility"
import { checkStorageFailureHook, type WorkspaceStorage } from "./storage"
import { stateRuntime } from "./stateContext"
import { refreshCausalReview } from "./stateCausalReviewLoader"
import type { WorkspaceView } from "./stateProjection"
import { inheritLocalMoveAccess } from "./runtime/workspaceAccess"
import type { WorkspaceEditorUpdate } from "./runtime/workspaceEditorUpdate"
import { withWorkspaceMutation } from "./workspaceMutation"
import { applyEditorUpdate } from "./stateEditorUpdate"
import { workspaceEditorHeads } from "./workspaceEditorDocument"
import type { WorkspaceWrite } from "./runtime/workspaceLocalChange"

export async function persistBrowserCommand(workspaceId: string, write: WorkspaceWrite, profile: LocalProfile, storage: WorkspaceStorage, callbacks: {
  publish(doc: Doc<WorkspaceDocumentV2>, view?: WorkspaceView): Promise<void>
  reconcile(): Promise<void>
  notify(workspaceId: string): void
}, followsSelection: boolean) {
  const { executeWorkspaceCommandInWorker } = await import("./runtime/workspaceDocumentWorkerClient")
  const transactionId = crypto.randomUUID()
  const request = { ...copyCommandData(write), workspaceId, transactionId, profile: captureIdentityProfile(profile) }
  const selection = stateRuntime.workspaceSelectionVersion
  const ensureSelection = () => {
    if (followsSelection && selection !== stateRuntime.workspaceSelectionVersion) {
      throw new Error("Workspace or Identity changed. Retry the edit.")
    }
  }
  const run = (retrying = false) => executeWorkspaceCommandInWorker(request, async writing => {
    if (stateRuntime.currentProfile !== profile) throw new Error("Identity changed during local workspace commit")
    if (retrying) ensureSelection()
    assertClientReleaseWritable("workspace-changes")
    if (writing) {
      if ("reviewChangeHash" in write && selection !== stateRuntime.workspaceSelectionVersion) throw new Error("Workspace changed. Retry the review.")
      checkStorageFailureHook()
    }
    const active = stateRuntime.activeDoc
    return active?.id === workspaceId ? workspaceEditorHeads(active).sort() : null
  })
  const committed = await run().catch(async error => {
    const receipt = await withWorkspaceMutation(workspaceId, () => storage.getReceipt(workspaceId, transactionId)).catch(() => null)
    if (!receipt || stateRuntime.currentProfile !== profile) throw error
    return run(true)
  })
  try {
    const needsReconciliation = await withWorkspaceMutation(workspaceId, async () => {
      if (stateRuntime.currentProfile !== profile || stateRuntime.activeDoc?.id !== workspaceId) return false
      if (!await storage.matchesEditorProjection(workspaceId, committed.revision, committed.heads) || !await publishBrowserCommand(workspaceId, committed, callbacks.publish)) return true
      await refreshCausalReview(storage, workspaceId)
      return false
    })
    if (needsReconciliation && stateRuntime.currentProfile === profile) await callbacks.reconcile()
  } finally {
    stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId })
    callbacks.notify(workspaceId)
  }
}

// Form drafts can contain reactive proxies, which postMessage cannot clone.
function copyCommandData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyCommandData) as T
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyCommandData(entry)])) as T
}

export async function reconcileBrowserEditor(active: Doc<WorkspaceDocumentV2>, storage: WorkspaceStorage,
  publish: (doc: Doc<WorkspaceDocumentV2>, view?: WorkspaceView) => Promise<void>): Promise<boolean> {
  const heads = workspaceEditorHeads(active).sort()
  const current = await storage.readAdmittedEditorState(active.id)
  if (stateRuntime.activeDoc !== active) return false
  if (current.current && current.heads?.join() === heads.join()) {
    await refreshCausalReview(storage, active.id)
    return false
  }
  const { readWorkspaceEditorUpdateInWorker } = await import("./runtime/workspaceDocumentWorkerClient")
  const next = await readWorkspaceEditorUpdateInWorker(active.id, heads)
  if (!next || stateRuntime.activeDoc !== active) return false
  if (!await storage.matchesEditorProjection(active.id, next.revision, next.heads)) return false
  if (stateRuntime.activeDoc !== active) return false
  const changed = heads.join() !== next.heads.join()
  if (changed && !await publishBrowserCommand(active.id, next, publish)) return false
  await refreshCausalReview(storage, active.id)
  return changed
}

async function publishBrowserCommand(workspaceId: string, committed: WorkspaceEditorUpdate,
  publish: (doc: Doc<WorkspaceDocumentV2>, view?: WorkspaceView) => Promise<void>) {
  const active = stateRuntime.activeDoc
  if (active?.id !== workspaceId) return true
  const activeHeads = workspaceEditorHeads(active).sort().join()
  if (activeHeads === committed.heads.join()) return true
  const updated = applyEditorUpdate(active, committed, { meta: stateRuntime.activeWorkspaceMeta, workspace: stateRuntime.workspace })
  if (!updated) return false
  if (committed.delta) inheritLocalMoveAccess(active, updated.doc)
  await publish(updated.doc, updated.view)
  return true
}
