import type { useTincanban } from "../state"
import type { PrivateReplicationState } from "./privateReplicationState"
import type { createPrivateReplicaRuntime } from "./privateReplicaLoop"
import type { ReplicationLifecycle } from "./privateReplicationActions"
import { defaultStorage } from "../storage"

export function createHistoryCompactionAction(tincanban: ReturnType<typeof useTincanban>, state: PrivateReplicationState,
  runtime: ReturnType<typeof createPrivateReplicaRuntime>, lifecycle: ReplicationLifecycle, automaticHistoryCompactions: Set<string>) {
  const { archiving, error, notice, historyNotices } = state
  return async function compactWorkspaceHistory(workspaceId: string): Promise<void> {
    if (archiving.value) throw new Error("Workspace history archiving is already running")
    const owner = lifecycle.identity(), epoch = lifecycle.epoch(), guard = runtime.captureSession(workspaceId, owner, epoch)
    guard()
    delete historyNotices.value[workspaceId]
    archiving.value = true
    automaticHistoryCompactions.add(workspaceId)
    notice.value = ""
    try {
      await defaultStorage.ensureHistoryProgress(workspaceId)
      guard()
      const transition = await defaultStorage.claimHistoryTransitionId(workspaceId)
      const { archiveWorkspaceHistoryLocally } = await import("./peerHistoryCapture")
      await archiveWorkspaceHistoryLocally({ app: tincanban, workspaceId, ...transition, guard })
      guard()
      if (tincanban.getActiveDoc()?.id === workspaceId) {
        await tincanban.switchWorkspace(workspaceId)
        guard()
      }
      await defaultStorage.completeHistoryTransition(workspaceId, transition.transitionId)
      guard()
      notice.value = "Older history archived. Previous versions remain available."
      historyNotices.value[workspaceId] = notice.value
    } catch (cause) {
      if (owner === lifecycle.identity() && epoch === lifecycle.epoch() && !lifecycle.disposed()) {
        error.value = cause instanceof Error ? cause.message : "Could not compact workspace history"
      }
      throw cause
    } finally { archiving.value = false; automaticHistoryCompactions.delete(workspaceId) }
  }
}
