import { workspaceEditorHeads, workspaceEditorHistoryPressure } from "../../workspaceEditorDocument"
import { syncWorkspace as sync } from "./workspaceSync"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import { createDeviceAccessRefresh } from "../peer/privateDeviceAccessRefresh"
import { createReplicationState, clearReplicationSessionState, reportDeviceSyncProblem, type PrivateReplicationState } from "./privateReplicationState"
import { createPrivateReplicationActions } from "./privateReplicationActions"
import { createPrivateReplicaUserActions } from "./privateReplicaUserActions"
import { startPrivateReplicationTriggers } from "./privateReplicationTriggers"
import { computed, onBeforeUnmount, watch } from "vue"
import { isRecent, lastConfirmedSync, replicaKey, type BoardFreshness, type BoardReplicaRead } from "./replicationHealth"
import type { useTincanban } from "../../state"
import { subscribeIdentityDevicePreferences } from "../identity/identityDevicePreferenceEvents"
import { createPrivateReplicaRuntime } from "./privateReplicaLoop"
import type { createPrivateReplicaDelivery } from "./privateReplicaFactory"
import { recordReplicaHealth } from "./replicaHealthRun"

export type BlindReplicationController = ReturnType<typeof useBlindReplication>
type App = ReturnType<typeof useTincanban>
type ReplicaRuntime = ReturnType<typeof createPrivateReplicaRuntime>
type ReplicaDelivery = ReturnType<typeof createPrivateReplicaDelivery>

/** Credentials remain in private local storage, never in the shared board. */
export function useBlindReplication(tincanban: App) {
  const state = createReplicationState()
  const { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, registeredDevices,
    pendingDeviceRevocations, revokedDeviceAccess, currentDeviceId, pendingRustyOperations, statuses, deviceSyncIssues, attachmentCoverage, now, busy, error, notice, historyNotices } = state
  let identity = "", session = 0, disposed = false
  let isReserved = () => false
  const isLive = (owner: string, epoch: number) => identity === owner && session === epoch && !disposed
  const runtime = createPrivateReplicaRuntime(tincanban, { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, statuses, deviceSyncIssues, attachmentCoverage }, {
    identity: () => identity, epoch: () => session, disposed: () => disposed,
  })
  const deviceAccess = createDeviceAccessRefresh(tincanban, state, runtime, (owner, epoch) => isLive(owner, epoch))
  const { personId, profileBinding, replica, fetchAttachment } = runtime
  const boardFreshness = computed<BoardFreshness>(() => {
    const active = configs.value.filter(config => config.workspaceId === tincanban.activeWorkspace.id && !config.removalPending)
    const observations = active.map(config => statuses.value[replicaKey(config)])
    const confirmed = observations.map(lastConfirmedSync).filter((time): time is number => time !== undefined)
    const checkedAt = confirmed.length ? Math.max(...confirmed) : undefined
    if (isRecent(checkedAt, now.value)) return { phase: "checked", checkedAt }
    if (observations.some(value => value?.phase === "syncing" || value?.retrying)) return { phase: "checking" }
    if (observations.some(value => value?.phase === "catching-up")) return { phase: "catching-up" }
    if (observations.some(value => value?.phase === "paused" || value?.phase === "error")) return { phase: "unavailable" }
    return { phase: confirmed.length ? "overdue" : "unknown" }
  })
  const reload = async (owner: string, epoch: number) => { await runtime.reload(owner, epoch); await deviceAccess.refresh(owner, epoch) }
  const link: { full: (duringAction?: boolean) => Promise<void> } = { full: () => Promise.resolve() }
  const actions = createPrivateReplicationActions(tincanban, state, runtime, {
    identity: () => identity, epoch: () => session, disposed: () => disposed, reload, syncNow: () => link.full(true),
  })
  const { exportAutomationAccess } = actions
  const delivery = lazyReplicaDelivery({
    state,
    hasConfiguredWork: () => configs.value.length + identityConfigs.value.length > 0 || Boolean(deviceSyncIssues.value.session),
    capture: () => ({ owner: identity, epoch: session }), live: isLive, reserved: () => isReserved(), replica, reload,
    provision: (owner, epoch) => runtime.provision(owner, epoch),
  })
  const { syncWorkspace, syncMirrors, compactWorkspaceHistory, checkLocalHistory } = workspaceMirrors(tincanban, state, runtime, actions.revoke)
  link.full = delivery.deliverFull
  const { busy: actionBusy, protect, syncNow: requestSyncNow } = createPrivateReplicaUserActions(
    () => delivery.currentPass(), () => runtime.captureSession(),
    async () => {
      const retryUnloaded = Boolean(deviceSyncIssues.value.session)
      await delivery.deliverFull(true)
      if (retryUnloaded) await syncMirrors()
    }, delivery.releaseReservation, () => syncMirrors(true))
  isReserved = () => actionBusy.value
  const protectedActions = protect(actions)
  const advance = (owner: string) => { const epoch = ++session; identity = owner; delivery.retire(); return epoch }
  const stop = watchRustyIdentity(tincanban, personId, profileBinding, state, runtime, deviceAccess, delivery, isLive, advance, () => syncMirrors())
  const stopHistory = watch(tincanban.docVersion, () => {
    void checkLocalHistory().catch(cause => reportDeviceSyncProblem(state, cause))
  })
  const stopTriggers = startPrivateReplicationTriggers(now, async () => {
    void syncMirrors().catch(cause => reportDeviceSyncProblem(state, cause))
    await delivery.deliverFull(false)
  })
  const stopPreferences = subscribeIdentityDevicePreferences(owner => {
    const epoch = session
    if (!isLive(owner, epoch)) return
    void runtime.reload(owner, epoch).then(() => {
      if (!isLive(owner, epoch)) return
      void syncMirrors().catch(cause => { if (isLive(owner, epoch)) reportDeviceSyncProblem(state, cause) })
      void Promise.all([delivery.deliverFull(), deviceAccess.refresh(owner, epoch)])
        .catch(cause => { if (isLive(owner, epoch)) reportDeviceSyncProblem(state, cause) })
    }).catch(cause => { if (isLive(owner, epoch)) reportDeviceSyncProblem(state, cause) })
  })
  const dispose = () => { disposed = true; delivery.retire(); stop(); stopHistory(); stopTriggers(); stopPreferences() }
  onBeforeUnmount(dispose)
  return { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, registeredDevices,
    pendingDeviceRevocations, revokedDeviceAccess, currentDeviceId, pendingRustyOperations, statuses, deviceSyncIssues, attachmentCoverage,
    now, busy, actionBusy, error, notice, historyNotices,
    ...protectedActions, exportAutomationAccess, syncNow: requestSyncNow, syncAllInBackground: async () => { await Promise.all([delivery.deliverFull(), syncMirrors()]) },
    syncWorkspace, compactWorkspaceHistory, fetchAttachment, boardFreshness, dispose }
}

function workspaceMirrors(tincanban: App, state: PrivateReplicationState, runtime: ReplicaRuntime,
  revoke: ReturnType<typeof createPrivateReplicationActions>["revoke"]) {
  const revoking = new Set<string>()
  const { configs, statuses, deviceSyncIssues, attachmentCoverage, historyNotices } = state
  const historyMaintenance = new Map<string, Promise<void>>()
  const archivedPressure = new Map<string, string>()
  async function syncWorkspace(intent: { workspaceId: string; changed: boolean }): Promise<void> {
    const guard = runtime.captureSession()
    const maintenance = historyMaintenance.get(intent.workspaceId)
    if (maintenance) await maintenance
    guard()
    await Promise.all(configs.value.filter(config => config.workspaceId === intent.workspaceId && !config.removalPending).map(async config => {
      const key = replicaKey(config)
      const live = () => { try { guard(); return true } catch { return false } }
      await recordReplicaHealth(config, statuses, async () => {
        let pressure: { baselineId: string | null; admittedChanges: number; encodedBytes: number; archiveRequired: boolean } | undefined
        const options = { send: !!config.writeToken, changed: intent.changed, reportPressure: (value: typeof pressure) => { pressure = value },
          onResponse: () => {
            guard()
            const current = statuses.value[key]
            if (current) current.lastResponseAt = Date.now()
          },
          observe: (read: BoardReplicaRead) => {
            if (read.phase !== "catching-up") return
            guard()
            statuses.value = { ...statuses.value, [key]: { phase: "catching-up", lastSyncedAt: statuses.value[key]?.lastSyncedAt, lastResponseAt: statuses.value[key]?.lastResponseAt } }
          },
          reportCoverage: (value: AttachmentCoverageStatus[]) => {
            guard(); attachmentCoverage.value = { ...attachmentCoverage.value, [key]: value }
          } }
        let complete = await sync(tincanban, config, guard, options)
        if (!complete) complete = await sync(tincanban, config, guard, { ...options, changed: false })
        guard()
        if (complete && pressure) await maintainHistory(intent.workspaceId, pressure.archiveRequired
          ? JSON.stringify([pressure.baselineId, pressure.admittedChanges, pressure.encodedBytes]) : undefined, guard)
        return complete
      }, live, deviceSyncIssues)
    }))
  }
  async function checkLocalHistory() {
    const workspaceId = tincanban.activeWorkspace.id
    if (!tincanban.ready.value || !workspaceId || configs.value.some(config => config.workspaceId === workspaceId)) return
    const doc = tincanban.getActiveDoc()
    if (doc?.id !== workspaceId) return
    const pressure = workspaceEditorHistoryPressure(doc)
    await maintainHistory(workspaceId, pressure?.ordinary || pressure?.compacted ? workspaceEditorHeads(doc).join() : undefined,
      runtime.captureSession(workspaceId))
  }
  async function maintainHistory(workspaceId: string, fingerprint: string | undefined, guard: () => void) {
    if (!fingerprint) { archivedPressure.delete(workspaceId); return }
    const active = typeof document === "undefined" ? null : document.activeElement as HTMLElement | null
    if (active && (active.isContentEditable || ["INPUT", "TEXTAREA"].includes(active.tagName))) return
    if (archivedPressure.get(workspaceId) === fingerprint || historyMaintenance.has(workspaceId) ||
        tincanban.activeWorkspace.id !== workspaceId || await tincanban.getWorkspaceRole(workspaceId) !== "owner") return
    guard()
    if (historyMaintenance.has(workspaceId)) return
    const run = compactWorkspaceHistory(workspaceId)
    historyMaintenance.set(workspaceId, run)
    try { await run; guard(); archivedPressure.set(workspaceId, fingerprint) }
    finally { if (historyMaintenance.get(workspaceId) === run) historyMaintenance.delete(workspaceId) }
  }
  async function syncMirrors(fresh = false): Promise<void> {
    await checkLocalHistory()
    const active = new Set<string>()
    const removals: Promise<void>[] = []
    for (const config of configs.value) {
      if (!config.removalPending) { active.add(config.workspaceId); continue }
      const key = replicaKey(config)
      if (revoking.has(key)) continue
      revoking.add(key)
      removals.push(revoke(config).finally(() => revoking.delete(key)))
    }
    await Promise.all([...removals, ...Array.from(active, workspaceId => syncWorkspace({ workspaceId, changed: fresh }))])
  }
  async function compactWorkspaceHistory(workspaceId: string): Promise<void> {
    const guard = runtime.captureSession(workspaceId), profile = tincanban.getCurrentProfile()
    if (!profile) throw new Error("Identity is unavailable for history archiving")
    guard()
    const { sha256Base64Url } = await import("../../domain/identity")
    const { updateLocal, deleteLocal } = await import("../../localDb")
    const key = `workspace-history-transition.v1.${await sha256Base64Url(new TextEncoder().encode(JSON.stringify([profile.identity.personId, workspaceId])))}`
    const transitionId = await updateLocal(key, value => {
      guard()
      if (value !== null && !/^[0-9a-f-]{36}$/i.test(value)) throw new Error("Stored history transition is invalid")
      return value ?? crypto.randomUUID()
    })
    const active = configs.value.filter(config => config.workspaceId === workspaceId && !config.removalPending)
    if (active.length > 1) throw new Error("History archiving requires one current Rusty mirror")
    const { compactWorkspaceHistory: compact } = await import("../../runtime/workspaceHistoryCompaction")
    if (active.length) {
      const { workspaceSyncAccess } = await import("./workspaceSyncAccess")
      const access = await workspaceSyncAccess(tincanban, active[0]!, guard)
      await access.run(() => compact({ workspaceId, profile, transitionId, ensureCurrent: guard,
        publication: { config: active[0]!, fetch: access.rusty.fetch, ensureCurrent: access.ensureCurrent } }))
    } else await compact({ workspaceId, profile, transitionId, ensureCurrent: guard })
    guard()
    await tincanban.reconcile(undefined, true, workspaceId)
    guard()
    await deleteLocal(key)
    historyNotices.value = { ...historyNotices.value, [workspaceId]: active.length
      ? "Older history archived and backed up to Rusty." : "Older history archived on this device." }
  }
  return { syncWorkspace, syncMirrors, compactWorkspaceHistory, checkLocalHistory }
}

function lazyReplicaDelivery(input: Parameters<typeof createPrivateReplicaDelivery>[0]): ReplicaDelivery {
  let delivery: ReplicaDelivery | undefined
  let loading: Promise<ReplicaDelivery> | undefined

  function invoke(run: (ready: ReplicaDelivery) => Promise<void>): Promise<void> {
    if (delivery) return run(delivery)
    const { owner, epoch } = input.capture()
    if (!owner || !input.hasConfiguredWork()) return Promise.resolve()
    loading ??= import("./privateReplicaFactory").then(module => delivery = module.createPrivateReplicaDelivery(input))
      .finally(() => { loading = undefined })
    return loading.then(ready => input.live(owner, epoch) ? run(ready) : undefined,
      cause => { if (input.live(owner, epoch)) reportDeviceSyncProblem(input.state, cause) })
  }

  return {
    deliverFull: duringAction => invoke(ready => ready.deliverFull(duringAction)),
    currentPass: () => delivery?.currentPass() ?? loading?.then(ready => ready.currentPass(), () => undefined) ?? Promise.resolve(),
    releaseReservation: () => { delivery?.releaseReservation() },
    retire: () => { delivery?.retire() },
  }
}

function watchRustyIdentity(tincanban: App, personId: () => string, profileBinding: ReplicaRuntime["profileBinding"], state: PrivateReplicationState, runtime: ReplicaRuntime, deviceAccess: ReturnType<typeof createDeviceAccessRefresh>, delivery: ReplicaDelivery, live: (owner: string, epoch: number) => boolean, advance: (owner: string) => number, syncMirrors: () => Promise<void>) {
  return watch([profileBinding, () => tincanban.getCurrentProfile()], async ([binding], previous) => {
    const owner = tincanban.ready.value ? personId() : ""
    const epoch = advance(owner)
    if (!binding || binding !== previous?.[0]) clearReplicationSessionState(state)
    deviceAccess.reset()
    runtime.clear()
    if (!owner) return
    try {
      await delivery.currentPass().catch(() => {})
      await runtime.reload(owner, epoch)
      if (!live(owner, epoch)) return
      void syncMirrors().catch(cause => { if (live(owner, epoch)) reportDeviceSyncProblem(state, cause) })
      await Promise.all([delivery.deliverFull(), deviceAccess.refresh(owner, epoch)])
    } catch (cause) { if (live(owner, epoch)) reportDeviceSyncProblem(state, cause) }
  }, { immediate: true })
}
