import { free, save } from "@automerge/automerge/slim"
import type { WorkspaceStorage } from "../storage"

export async function persistReviewDismissal(storage: WorkspaceStorage, workspaceId: string,
  changeHash: string, dismissed: boolean): Promise<void> {
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const evidence = await transaction.loadCausalEvidence()
    const decision = evidence?.decisions.find(item => item.hash === changeHash)
    if (!evidence || !decision || decision.status.type === "admitted") throw new Error("Workspace change history is unavailable")
    const dismissedHashes = new Set(evidence.dismissedHashes ?? [])
    if (dismissedHashes.has(changeHash) === dismissed) return
    if (dismissed) dismissedHashes.add(changeHash)
    else dismissedHashes.delete(changeHash)
    const loaded = await transaction.loadWorkspaceDoc()
    if (!loaded) throw new Error("Workspace content is unavailable")
    try {
      await transaction.commitWorkspace(loaded.doc, save(loaded.doc), [], undefined, {
        ...evidence, dismissedHashes: [...dismissedHashes].sort(),
      })
    } finally { free(loaded.doc) }
  })
}
