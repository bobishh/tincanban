import { defaultStorage } from "./storage"
import { stateRuntime } from "./stateContext"

export async function refreshCausalReview(storage = defaultStorage, workspaceId = stateRuntime.activeDoc?.id): Promise<void> {
  if (stateRuntime.activeDoc && workspaceId !== stateRuntime.activeDoc.id) return
  if (!workspaceId) {
    stateRuntime.causalReview.value = []
    return
  }
  const causalReview = await loadReviewAction()
  if (!causalReview) return
  await causalReview.refreshCausalReview(storage, workspaceId)
}
export async function loadReviewAction() {
  try { return await import("./stateCausalReview") }
  catch {
    stateRuntime.causalReviewError.value = "Workspace change review could not load. Reload to retry."
    return null
  }
}
