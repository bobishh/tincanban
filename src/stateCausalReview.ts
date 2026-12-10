import { workspaceAuthorityIsInvalid } from "./sync/changeAuthorization"
import { defaultStorage, type WorkspaceStorage } from "./storage"
import { stateRuntime } from "./stateContext"
import { readCausalReviewInWorker } from "./sync/workspaceDocumentWorkerClient"

let reviewRefresh = 0

export async function refreshCausalReview(storage = defaultStorage, workspaceId = stateRuntime.activeDoc?.id): Promise<void> {
  if (stateRuntime.activeDoc && workspaceId !== stateRuntime.activeDoc.id) return
  const request = ++reviewRefresh
  if (!workspaceId) {
    stateRuntime.causalReview.value = []
    return
  }
  const stillSelected = () => request === reviewRefresh && stateRuntime.activeDoc?.id === workspaceId
  const invalid = await workspaceAuthorityIsInvalid(workspaceId)
  if (!stillSelected()) return
  if (invalid) {
    stateRuntime.causalReview.value = []
    stateRuntime.causalReviewError.value = "Workspace authority is unavailable. Showing the last admitted content read-only."
    return
  }
  try {
    const review = await readCausalReview(storage, workspaceId)
    if (!stillSelected()) return
    stateRuntime.causalReview.value = review
    stateRuntime.causalReviewError.value = ""
  } catch {
    if (!stillSelected()) return
    stateRuntime.causalReview.value = []
    stateRuntime.causalReviewError.value = "Workspace change review could not load. Reload to retry."
  }
}

async function readCausalReview(storage: WorkspaceStorage, workspaceId: string) {
  if (typeof window === "undefined") {
    const { projectCausalReview } = await import("./sync/workspaceReviewProjection")
    return projectCausalReview(await storage.loadCausalEvidence(workspaceId))
  }
  return readCausalReviewInWorker(workspaceId)
}

export async function setCausalChangeDismissed(changeHash: string, dismissed: boolean, storage = defaultStorage): Promise<void> {
  const workspaceId = stateRuntime.activeDoc?.id
  if (!workspaceId) throw new Error("Workspace not hydrated")
  if (typeof window === "undefined") {
    const { persistReviewDismissal } = await import("./sync/workspaceReviewDismissal")
    await persistReviewDismissal(storage, workspaceId, changeHash, dismissed)
  } else {
    const { setCausalReviewDismissalInWorker } = await import("./sync/workspaceDocumentWorkerClient")
    await setCausalReviewDismissalInWorker(workspaceId, changeHash, dismissed)
  }
  if (stateRuntime.activeDoc?.id === workspaceId) await refreshCausalReview(storage, workspaceId)
}
