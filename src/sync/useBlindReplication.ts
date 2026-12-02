import { createDeviceAccessRefresh } from "./privateDeviceAccessRefresh"
import { createReplicationState, clearReplicationSessionState, reportDeviceSyncProblem, type PrivateReplicationState } from "./privateReplicationState"
import { createPrivateReplicationActions } from "./privateReplicationActions"
import { createPrivateReplicaUserActions } from "./privateReplicaUserActions"
import { startPrivateReplicationTriggers } from "./privateReplicationTriggers"
import { computed, onBeforeUnmount, shallowRef, watch, type Ref } from "vue"
import { getChangesMetaSince, stats, type Doc } from "@automerge/automerge/slim"
import type { useTincanban } from "../state"
import { subscribeIdentityDevicePreferences } from "./identityDevicePreferenceEvents"
import { createPrivateReplicaRuntime } from "./privateReplicaLoop"
import type { createBoardFreshness } from "./replicaHealthRun"
import type { BoardFreshness } from "./replicationHealth"
import { defaultStorage } from "../storage"
import { HISTORY_ACTIVE_BYTE_LIMIT, HISTORY_ACTIVE_CHANGE_LIMIT } from "../storageJournalRecords"
import type { createPrivateReplicaDelivery } from "./privateReplicaFactory"

export type BlindReplicationController = ReturnType<typeof useBlindReplication>
type App = ReturnType<typeof useTincanban>
type ReplicaRuntime = ReturnType<typeof createPrivateReplicaRuntime>
type Freshness = ReturnType<typeof createBoardFreshness>
type ReplicaDelivery = ReturnType<typeof createPrivateReplicaDelivery>

/** Credentials remain in private local storage, never in the shared board. */
export function useBlindReplication(tincanban: App) {
  const state = createReplicationState()
  const { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, registeredDevices,
    pendingDeviceRevocations, revokedDeviceAccess, currentDeviceId, pendingRustyOperations, statuses, deviceSyncIssues, attachmentCoverage, now, busy, error, notice, historyNotices } = state
  let identity = "", session = 0, disposed = false
  let isReserved = () => false
  const isLive = (owner: string, epoch: number) => identity === owner && session === epoch && !disposed
  const freshness = shallowRef<Freshness>()
  const runtime = createPrivateReplicaRuntime(tincanban, { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, statuses, deviceSyncIssues, attachmentCoverage }, {
    identity: () => identity, epoch: () => session, disposed: () => disposed,
  })
  const deviceAccess = createDeviceAccessRefresh(tincanban, state, runtime, (owner, epoch) => isLive(owner, epoch))
  const { personId, profileBinding, replica, fetchAttachment } = runtime
  const history = createActiveHistoryCompaction({ workspaceId: () => tincanban.activeWorkspace.id,
    archiving: state.archiving, reserved: () => isReserved(), live: isLive, activeDocument: () => tincanban.getActiveDoc() })
  const reload = async (owner: string, epoch: number) => { await runtime.reload(owner, epoch); await deviceAccess.refresh(owner, epoch) }
  const link: { full: (duringAction?: boolean) => Promise<void> } = { full: () => Promise.resolve() }
  const actions = createPrivateReplicationActions(tincanban, state, runtime, {
    identity: () => identity, epoch: () => session, disposed: () => disposed, reload, syncNow: () => link.full(true),
  }, history.automatic)
  const { revoke, compactWorkspaceHistory, exportAutomationAccess } = actions
  const delivery = lazyReplicaDelivery({
    state, activeWorkspaceId: () => tincanban.activeWorkspace.id, freshness,
    hasConfiguredWork: () => configs.value.length + identityConfigs.value.length > 0 || Boolean(deviceSyncIssues.value.session),
    capture: () => ({ owner: identity, epoch: session }), live: isLive, reserved: () => isReserved(), replica, revoke, reload,
    provision: (owner, epoch) => runtime.provision(owner, epoch),
    maintainWriters: (owner, epoch) => { void runtime.runWriterMaintenance(owner, epoch) },
    afterFullPass: scheduleHistory,
  })
  async function archiveAndQueueBackup(workspaceId: string): Promise<void> {
    await compactWorkspaceHistory(workspaceId)
    void delivery.deliverBoard({ workspaceId, changed: true })
  }
  async function scheduleHistory(owner: string, epoch: number): Promise<void> {
    try {
      await history.compact(owner, epoch, archiveAndQueueBackup, delivery.releaseReservation)
    } catch (cause) {
      if (isLive(owner, epoch)) reportDeviceSyncProblem(state, cause)
    }
  }
  link.full = delivery.deliverFull
  const { busy: actionBusy, protect, syncNow: requestSyncNow } = createPrivateReplicaUserActions(
    () => Promise.all([delivery.currentPass(), history.pending()]), () => runtime.captureSession(tincanban.activeWorkspace.id),
    () => delivery.deliverFull(true), () => { void scheduleHistory(identity, session) }, delivery.releaseReservation,
    () => history.pending() ?? Promise.resolve(),
    () => state.archiving.value ? Promise.resolve() : delivery.checkBoardDuringManualSync(tincanban.activeWorkspace.id))
  isReserved = () => actionBusy.value
  const protectedActions = protect({ ...actions, compactWorkspaceHistory: archiveAndQueueBackup })
  const scheduleOnBoardChange = (intent: { workspaceId: string; changed: boolean }) => {
    if (identity && intent.workspaceId === tincanban.activeWorkspace.id && tincanban.getActiveDoc()) void scheduleHistory(identity, session)
    return delivery.deliverBoard(intent)
  }
  const sessionView = () => ({ identity, session, disposed })
  const advance = (owner: string) => { const epoch = ++session; identity = owner; delivery.retire(); return epoch }
  const stop = watchRustyIdentity(tincanban, personId, profileBinding, state, freshness, runtime, deviceAccess, delivery, isLive, advance)
  const stopTriggers = startPrivateReplicationTriggers(now,
    resumed => delivery.deliverFull(false, resumed ? tincanban.activeWorkspace.id : undefined), () => freshness.value?.reset())
  const stopPreferences = subscribeIdentityDevicePreferences(owner => {
    void refreshPrivatePreferences(owner, sessionView, reload, () => delivery.deliverFull(), () => delivery.currentPass(), cause => reportDeviceSyncProblem(state, cause))
  })
  onBeforeUnmount(() => { disposed = true; delivery.retire(); stop(); stopTriggers(); stopPreferences() })
  return { configs, identityConfigs, preferenceConflicts, profileSetupErrors, profilePermissionUpdates, registeredDevices,
    pendingDeviceRevocations, revokedDeviceAccess, currentDeviceId, pendingRustyOperations, statuses, deviceSyncIssues, attachmentCoverage,
    boardFreshness: computed<BoardFreshness>(() => freshness.value?.status.value ?? { phase: "unknown" }), now, busy, actionBusy, error, notice, historyNotices,
    ...protectedActions, exportAutomationAccess, syncNow: requestSyncNow, syncWorkspace: scheduleOnBoardChange, fetchAttachment }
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
    deliverBoard: intent => invoke(ready => ready.deliverBoard(intent)),
    deliverFull: (duringAction, refreshWorkspaceId) => invoke(ready => ready.deliverFull(duringAction, refreshWorkspaceId)),
    checkBoardDuringManualSync: id => invoke(ready => ready.checkBoardDuringManualSync(id)),
    currentPass: () => delivery?.currentPass() ?? loading?.then(ready => ready.currentPass(), () => undefined) ?? Promise.resolve(),
    releaseReservation: () => { delivery?.releaseReservation() },
    retire: () => { delivery?.retire() },
  }
}

function watchRustyIdentity(tincanban: App, personId: () => string, profileBinding: ReplicaRuntime["profileBinding"], state: PrivateReplicationState, freshness: Ref<Freshness | undefined>, runtime: ReplicaRuntime, deviceAccess: ReturnType<typeof createDeviceAccessRefresh>, delivery: ReplicaDelivery, live: (owner: string, epoch: number) => boolean, advance: (owner: string) => number) {
  return watch([profileBinding, () => tincanban.getCurrentProfile()], async ([binding], previous) => {
    const owner = tincanban.ready.value ? personId() : ""
    const epoch = advance(owner)
    freshness.value?.reset()
    if (!binding || binding !== previous?.[0]) clearReplicationSessionState(state)
    deviceAccess.reset()
    runtime.clear()
    if (!owner) return
    try {
      await delivery.currentPass().catch(() => {})
      await runtime.reload(owner, epoch)
      if (!live(owner, epoch)) return
      await Promise.all([delivery.deliverFull(), deviceAccess.refresh(owner, epoch)])
    } catch (cause) { if (live(owner, epoch)) reportDeviceSyncProblem(state, cause) }
  }, { immediate: true })
}

async function refreshPrivatePreferences(owner: string, current: () => { identity: string; session: number; disposed: boolean }, reload: (owner: string, epoch: number) => Promise<void>, sync: () => Promise<void>, wait: () => Promise<void>, report: (cause: unknown) => void) {
  const started = current()
  if (owner !== started.identity || started.disposed) return
  try {
    await wait().catch(() => {})
    await reload(owner, started.session)
    const next = current()
    if (owner === next.identity && started.session === next.session && !next.disposed) await sync()
  } catch (cause) {
    const next = current()
    if (owner === next.identity && started.session === next.session && !next.disposed) report(cause)
  }
}

const activeHistoryOperationLimit = 250_000

function createActiveHistoryCompaction(input: { workspaceId: () => string; archiving: Ref<boolean>; reserved: () => boolean;
  live: (owner: string, epoch: number) => boolean; activeDocument: App["getActiveDoc"] }) {
  const automatic = new Set<string>()
  const operationPressure = new WeakMap<Doc<unknown>, { baselineId: string | null; exceedsLimit: boolean }>()
  let pending: Promise<void> | undefined
  const canCompact = (owner: string, epoch: number) => input.live(owner, epoch) && !input.archiving.value && !input.reserved() && !pending && !hasActiveTextEditor()
  async function compact(owner: string, epoch: number, compactWorkspace: (workspaceId: string) => Promise<unknown>, onSettled: () => void) {
    if (!canCompact(owner, epoch)) return
    const workspaceId = input.workspaceId()
    const boardOwner = input.activeDocument()?.ownerPersonId
    if (!workspaceId || automatic.has(workspaceId) || boardOwner && boardOwner !== owner) return
    const progress = await defaultStorage.ensureHistoryProgress(workspaceId)
    if (!canCompact(owner, epoch) || input.workspaceId() !== workspaceId || automatic.has(workspaceId)) return
    if (!progress.transitionId && progress.admittedChanges < HISTORY_ACTIVE_CHANGE_LIMIT &&
      progress.encodedBytes < HISTORY_ACTIVE_BYTE_LIMIT && !hasOperationPressure(workspaceId, progress.baselineId)) return
    automatic.add(workspaceId)
    pending = compactWorkspace(workspaceId).then(() => undefined, () => undefined).finally(() => {
      automatic.delete(workspaceId)
      pending = undefined
      onSettled()
    })
  }
  function hasOperationPressure(workspaceId: string, baselineId: string | null): boolean {
    // Measure the already-open document without loading other workspaces during sync.
    const doc = input.activeDocument()
    if (doc?.id !== workspaceId) return false
    const prior = operationPressure.get(doc)
    if (prior?.baselineId === baselineId) return prior.exceedsLimit
    const operations = stats(doc).numOps
    const exceedsLimit = operations >= activeHistoryOperationLimit &&
      operations - historyOperationAllowance(doc, baselineId) >= activeHistoryOperationLimit
    operationPressure.set(doc, { baselineId, exceedsLimit })
    return exceedsLimit
  }
  return { automatic, pending: () => pending, compact }
}

function historyOperationAllowance(doc: Doc<unknown>, baselineId: string | null): number {
  const changes = getChangesMetaSince(doc, [])
  // A bulk import can account for most operations in the current board.
  // For uncheckpointed history, use operations outside the largest change as the trigger.
  if (baselineId === null) {
    return changes.reduce((largest, change) => Math.max(largest, change.maxOp - change.startOp + 1), 0)
  }
  const roots = changes.filter(change => change.deps.length === 0)
  const root = roots[0]
  // The persisted basis and the visible document can advance at different times.
  // Only subtract a recognized compact genesis; otherwise wait for them to agree.
  if (roots.length !== 1 || !root?.message?.includes('"kind":"workspace-history-basis"')) return Infinity
  return root.maxOp - root.startOp + 1
}

/** Automatic archive work waits while the user is editing; replica delivery keeps running. */
function hasActiveTextEditor(): boolean {
  const element = typeof document === "undefined" ? null : document.activeElement
  if (!element) return false
  if ("isContentEditable" in element && element.isContentEditable === true) return true
  if (element.tagName === "TEXTAREA" || element.tagName === "SELECT") return true
  return element.tagName === "INPUT" && !/^(button|checkbox|radio|range|reset|submit|file|color|hidden|image)$/.test((element as HTMLInputElement).type)
}
