import { ref } from "vue"
import type { createPrivateReplicationActions } from "./privateReplicationActions"

/** Reserve one user request without disabling controls for background I/O. Drain follows every settlement, including failure. */
export function createPrivateReplicaUserActions(waitForBackground: () => Promise<unknown>, captureSession: () => () => void,
  syncNow: () => Promise<void>, afterSync: () => void, onActionSettled: () => void, waitForHistory: () => Promise<unknown>,
  checkActiveBoard: () => Promise<void>) {
  const busy = ref(false)
  function manual<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>, drain = true,
    wait: (...args: Args) => Promise<unknown> = waitForBackground) {
    return async (...args: Args): Promise<Result> => {
      if (busy.value) throw new Error("Another sync action is already pending")
      const guard = captureSession()
      guard()
      busy.value = true
      try {
        await wait(...args)
        guard()
        return await operation(...args)
      } finally {
        busy.value = false
        if (drain) onActionSettled()
      }
    }
  }
  function protect(actions: ReturnType<typeof createPrivateReplicationActions>) {
    return {
      attach: manual(actions.attach), resumeRustyOperation: manual(actions.resumeRustyOperation), forgetRusty: manual(actions.forgetRusty),
      addRustyConnection: manual(actions.addRustyConnection), attachAfterIdentityApproval: manual(actions.attachAfterIdentityApproval),
      updateDeviceAccess: manual(actions.updateDeviceAccess), revokeIdentityDevice: manual(actions.revokeIdentityDevice),
      recoverCredentialConflict: manual(actions.recoverCredentialConflict),
      compactWorkspaceHistory: manual(actions.compactWorkspaceHistory, true, waitForHistory),
      remove: manual(actions.remove),
    }
  }
  const runSyncNow = manual<[onChecked?: () => void], void>(async onChecked => {
    await syncNow()
    // Read the completed result before releasing queued background work.
    onChecked?.()
  }, false, () => Promise.all([checkActiveBoard(), waitForBackground()]))
  return { busy, protect, syncNow: (onChecked?: () => void) => runSyncNow(onChecked).then(afterSync).finally(onActionSettled) }
}
