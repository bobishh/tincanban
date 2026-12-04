import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { archiveWorkspaceHistoryLocally } from "./peerHistoryCapture"

/** Hold the claimed transition until the active board has reloaded its saved basis. */
export async function compactPrivateHistory(app: ReturnType<typeof useTincanban>, workspaceId: string, guard: () => void): Promise<void> {
  await defaultStorage.ensureHistoryProgress(workspaceId)
  guard()
  const transition = await defaultStorage.claimHistoryTransitionId(workspaceId)
  await archiveWorkspaceHistoryLocally({ app, workspaceId, ...transition, guard })
  guard()
  if (app.getActiveDoc()?.id === workspaceId) {
    await app.switchWorkspace(workspaceId)
    guard()
  }
  await defaultStorage.completeHistoryTransition(workspaceId, transition.transitionId)
}
