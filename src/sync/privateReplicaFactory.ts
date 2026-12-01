import { createReplicaDelivery, type DeliveryJob, type DeliverySession } from "./replicaDelivery"
import { reportDeviceSyncProblem, type PrivateReplicationState } from "./privateReplicationState"
import type { createPrivateReplicaRuntime } from "./privateReplicaLoop"
import type { createBoardFreshness, recordReplicaHealth } from "./replicaHealthRun"
import { requiresRustyPermissionMigration } from "./rustyPermissionMigration"
import { listPendingWorkspaceDepartures } from "../storageWorkspaceDeparture"
import type { Ref } from "vue"
import type { useTincanban } from "../state"
import { canonicalizeJson } from "../domain/identity"
import type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig, PrivateReplicaConflictSummary } from "./blindReplication"
import { replicaKey, type ReplicaHealth } from "./replicationHealth"
import { getPrivateReplicaConfigurations, getPrivateReplicaConflictSummaries, persistPrivateReplicaProgress, readReplicaWriterUpgrade } from "./privateReplicaRepository"
import { provisionIdentityReplicas } from "./provisionIdentityReplicas"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import type { ReplicaWriterUpgrade } from "./privateReplicaPreferences"
import { defaultStorage } from "../storage"
import type { BoardReplicaRead } from "./replicationHealth"
import { privateReplicaConfigurationKey, privateReplicaOperationKey } from "./privateReplicaBinding"
import type * as BlindReplicaStore from "./blindReplicaStore"

type Replica = { binding: string; sync: (observeRead?: (result: BoardReplicaRead) => void) => Promise<boolean | void>; pull?: () => Promise<boolean>; flushCurrentSnapshot?: () => Promise<void> }
type Session = { owner: string; epoch?: number; guard: () => void; reload: () => Promise<void>;
  configs: Ref<BlindReplicaConfig[]>; cache: Map<string, Replica>; attachmentCoverage?: Ref<Record<string, AttachmentCoverageStatus[]>>;
  queueWriterMaintenance?: (config: BlindReplicaConfig) => void }
type State = { configs: Ref<BlindReplicaConfig[]>; identityConfigs: Ref<IdentityReplicaConfig[]>; statuses: Ref<Record<string, ReplicaHealth>>;
  profileSetupErrors: Ref<Record<string, string>>; profilePermissionUpdates?: Ref<string[]>; deviceSyncIssues?: Ref<Record<string, string>>;
  preferenceConflicts?: Ref<PrivateReplicaConflictSummary[]>; attachmentCoverage?: Ref<Record<string, AttachmentCoverageStatus[]>> }

export async function provisionPrivateReplicas(app: ReturnType<typeof useTincanban>, state: State,
  guard: () => void, reload: () => Promise<void>): Promise<string[]> {
  const configurations = state.configs.value.filter(config => !config.removalPending)
  const migrations: string[] = []
  guard()
  const errors = configurations.length ? await provisionIdentityReplicas(app, configurations,
    new Set(state.identityConfigs.value.map(config => config.origin)), guard, origin => migrations.push(origin)) : {}
  guard()
  state.profileSetupErrors.value = errors
  if (state.profilePermissionUpdates) state.profilePermissionUpdates.value = migrations
  await reload()
  return Object.entries(errors).map(([origin, reason]) => `Profile (${new URL(origin).host}): ${reason}`)
}

export async function reloadPrivateReplicas(owner: string, state: State, cache: Map<string, Replica>, isCurrent: () => boolean): Promise<void> {
  const root = await defaultStorage.loadPersonalRootForIdentity(owner)
  const departing = new Set((await listPendingWorkspaceDepartures()).filter(entry => entry.personId === owner).map(entry => entry.workspaceId))
  const saved = (await getPrivateReplicaConfigurations(owner)).filter(config => config.purpose === "identity" ||
    root?.identity.personId !== owner || !root.workspaces[config.workspaceId]?.forgotten || departing.has(config.workspaceId))
  const conflicts = await getPrivateReplicaConflictSummaries(owner)
  if (!isCurrent()) return
  state.configs.value = saved.filter((config): config is BlindReplicaConfig => config.purpose !== "identity")
  state.identityConfigs.value = saved.filter((config): config is IdentityReplicaConfig => config.purpose === "identity")
  if (state.preferenceConflicts) state.preferenceConflicts.value = conflicts
  const keys = new Set(saved.map(replicaKey))
  for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key)
  if (state.deviceSyncIssues) state.deviceSyncIssues.value = Object.fromEntries(Object.entries(state.deviceSyncIssues.value).filter(([key]) => keys.has(key)))
  state.statuses.value = Object.fromEntries(Object.entries(state.statuses.value).filter(([key]) => keys.has(key)))
  if (state.attachmentCoverage) {
    state.attachmentCoverage.value = Object.fromEntries(Object.entries(state.attachmentCoverage.value).filter(([key]) => keys.has(key)))
  }
}

/** Removal maintenance loads with the connection adapters, independently of local board startup. */
export function forgetPrivateReplica(config: PrivateReplicaConfig, state: State, cache: Map<string, Replica>) {
  const key = replicaKey(config)
  cache.delete(key)
  if (state.deviceSyncIssues) { const next = { ...state.deviceSyncIssues.value }; delete next[key]; state.deviceSyncIssues.value = next }
  const statuses = { ...state.statuses.value }
  delete statuses[key]
  state.statuses.value = statuses
  if (state.attachmentCoverage) {
    const coverage = { ...state.attachmentCoverage.value }
    delete coverage[key]
    state.attachmentCoverage.value = coverage
  }
}

function requiresWriterRecovery(config: PrivateReplicaConfig, upgrade: ReplicaWriterUpgrade | undefined): config is BlindReplicaConfig {
  if (config.purpose === "identity" || !upgrade) return false
  return !upgrade.localActivated || (upgrade.confirmed?.payload.revision ?? 0) > config.policyRevision
}

/** Share construction so concurrent callers use one replica operation queue. */
const constructing = new WeakMap<Session["cache"], Map<string, Promise<Replica>>>()
let blindReplicaStore: Promise<typeof BlindReplicaStore> | undefined
const loadBlindReplicaStore = () => blindReplicaStore ??= import("./blindReplicaStore")

function applyPersistedReplicaProgress(configs: Ref<BlindReplicaConfig[]>, value: BlindReplicaConfig) {
  const credential = privateReplicaConfigurationKey(value)
  const index = configs.value.findIndex(config => privateReplicaConfigurationKey(config) === credential)
  if (index < 0) return
  const current = configs.value[index]!
  if (current.cursor === value.cursor && current.lastUploaded === value.lastUploaded) return
  const next = configs.value.slice()
  next[index] = { ...current, cursor: value.cursor, lastUploaded: value.lastUploaded }
  configs.value = next
}

export function resolvePrivateReplica(app: ReturnType<typeof useTincanban>, config: PrivateReplicaConfig, session: Session): Promise<Replica> {
  session.guard()
  const key = privateReplicaOperationKey(session.owner, session.epoch ?? null, config)
  let pending = constructing.get(session.cache)
  if (!pending) { pending = new Map(); constructing.set(session.cache, pending) }
  const existing = pending.get(key)
  if (existing) return existing.then(replica => { session.guard(); return replica })
  const run = constructPrivateReplica(app, config, session).finally(() => { pending.delete(key) })
  pending.set(key, run)
  return run
}

async function constructPrivateReplica(app: ReturnType<typeof useTincanban>, config: PrivateReplicaConfig, session: Session): Promise<Replica> {
  const { owner, guard, configs, cache } = session
  config = JSON.parse(canonicalizeJson(config)) as PrivateReplicaConfig
  guard()
  const pendingWriterUpgrade = config.purpose !== "identity" ? await readReplicaWriterUpgrade(owner, config) : undefined
  if (requiresWriterRecovery(config, pendingWriterUpgrade)) {
    const { ensureWorkspaceReplicaWriter } = await import("./workspaceReplicaWriter")
    guard()
    config = await ensureWorkspaceReplicaWriter(app, config, guard, { storageOnly: true })
    await session.reload()
    guard()
  }
  const key = replicaKey(config)
  const binding = privateReplicaConfigurationKey(config)
  const cached = cache.get(key)
  if (cached?.binding === binding) return cached
  if (session.attachmentCoverage) session.attachmentCoverage.value = { ...session.attachmentCoverage.value, [key]: [] }
  const implementation = config.purpose === "identity"
    ? await import("./identityReplicaStore").then(module => {
      guard()
      const profile = app.getCurrentProfile()
      if (!profile) throw new Error("Identity unavailable during private replication")
      return module.createIdentityReplica(config, profile, guard)
    })
    : await loadBlindReplicaStore().then(module => {
      guard()
      return module.createBlindReplica(config, app, guard, async (value, configurations) => {
        guard()
        if (!configurations) await persistPrivateReplicaProgress(owner, value, guard)
        guard()
        // One scope's completion carries an old full list. Patch only that scope's cursor.
        applyPersistedReplicaProgress(configs, value)
      }, states => {
        guard()
        if (session.attachmentCoverage) session.attachmentCoverage.value = { ...session.attachmentCoverage.value, [key]: states }
      })
    })
  guard()
  const result: Replica = { binding, sync: async observeRead => {
    const synced = await implementation.sync(observeRead)
    if (config.purpose !== "identity" && (config.minimumWriterVersion !== 2 || pendingWriterUpgrade)) session.queueWriterMaintenance?.(config)
    return synced
  } }
  if (typeof implementation.pull === "function") {
    result.pull = async () => { guard(); const caughtUp = await implementation.pull(); guard(); return caughtUp }
  }
  if ("flushCurrentSnapshot" in implementation && typeof implementation.flushCurrentSnapshot === "function") {
    result.flushCurrentSnapshot = () => implementation.flushCurrentSnapshot()
  }
  cache.set(key, result)
  return result
}

type Freshness = ReturnType<typeof createBoardFreshness>
type HealthRun = { recordReplicaHealth: typeof recordReplicaHealth; createBoardFreshness: typeof createBoardFreshness }

type PrivateReplicaDeliveryInput = {
  state: PrivateReplicationState
  activeWorkspaceId: () => string
  freshness: Ref<Freshness | undefined>
  capture: () => DeliverySession
  live: (owner: string, epoch: number) => boolean
  reserved: () => boolean
  replica: ReturnType<typeof createPrivateReplicaRuntime>["replica"]
  revoke: (config: BlindReplicaConfig) => Promise<unknown>
  reload: (owner: string, epoch: number) => Promise<void>
  provision: (owner: string, epoch: number) => Promise<string[]>
  maintainWriters: (owner: string, epoch: number) => void
  afterFullPass: (owner: string, epoch: number) => Promise<void>
  hasConfiguredWork: () => boolean
}

export function createPrivateReplicaDelivery(input: PrivateReplicaDeliveryInput) {
  const { state } = input
  let recorded: HealthRun | undefined
  const health = async () => {
    recorded ??= await import("./replicaHealthRun")
    input.freshness.value ??= recorded.createBoardFreshness(state.configs, state.now, () => input.capture().owner, input.activeWorkspaceId)
    return recorded
  }
  const matches = (session: DeliverySession) => input.live(session.owner, session.epoch)
  return createReplicaDelivery({
    capture: input.capture, matches, accessReserved: input.reserved,
    canStart: duringAction => !state.busy.value && !state.archiving.value && (!input.reserved() || duringAction) &&
      matches(input.capture()) && Boolean(input.capture().owner) && input.hasConfiguredWork(),
    activeWorkspaceId: input.activeWorkspaceId,
    workspaceJobs: session => state.configs.value.map(config => ({
      ...jobFor(config, session, current => readBoard(health, input, config, current)),
      workspaceId: config.workspaceId, selectable: !config.removalPending,
    })),
    backgroundJobs: session => state.identityConfigs.value.map(config =>
      jobFor(config, session, current => readProfile(health, input, config, current))),
    prepare: async () => { await health() },
    reload: session => input.reload(session.owner, session.epoch),
    provision: session => input.provision(session.owner, session.epoch),
    maintainWriters: session => { input.maintainWriters(session.owner, session.epoch) },
    catchingUp: () => Object.values(state.statuses.value).some(status => status.phase === "catching-up"),
    begin: boardOnly => { beginDeliveryPass(state, boardOnly) },
    end: () => { state.busy.value = false },
    report: (failures, boardOnly) => { reportDeliveryPass(state, failures, boardOnly) },
    fail: (cause, session) => { if (matches(session)) reportDeviceSyncProblem(input.state, cause) },
    afterFullPass: session => input.afterFullPass(session.owner, session.epoch),
  }, 2)

  function jobFor(config: PrivateReplicaConfig, session: DeliverySession, run: DeliveryJob["run"]): DeliveryJob {
    const key = privateReplicaOperationKey(session.owner, session.epoch, config)
    const list = config.purpose === "identity" ? state.identityConfigs : state.configs
    return { key, run, available: () => list.value.some(candidate =>
      privateReplicaOperationKey(session.owner, session.epoch, candidate) === key) }
  }
}

function beginDeliveryPass(state: PrivateReplicationState, boardOnly: boolean) {
  state.busy.value = true
  if (boardOnly) return
  state.error.value = ""; state.notice.value = ""
  state.deviceSyncIssues.value = Object.fromEntries(Object.entries(state.deviceSyncIssues.value).filter(([key]) => key !== "session"))
}

function reportDeliveryPass(state: PrivateReplicationState, failures: readonly string[], boardOnly: boolean) {
  if (failures.length) state.error.value = failures.join("; ")
  else if (!boardOnly && !Object.keys(state.deviceSyncIssues.value).length) state.notice.value = "Configured encrypted replicas synchronized."
}

async function readBoard(health: () => Promise<HealthRun>, input: PrivateReplicaDeliveryInput, config: BlindReplicaConfig, current: () => boolean) {
  const module = await health()
  const checks = input.freshness.value
  if (!checks) return
  const message = await module.recordReplicaHealth(config, input.state.statuses, async () => {
    if (config.removalPending) { await input.revoke(config); return }
    return checks.check(config, current, async observeRead => (await input.replica(config)).sync(observeRead))
  }, current, input.state.deviceSyncIssues)
  return message && `Board (${new URL(config.origin).host}): ${message}`
}

async function readProfile(health: () => Promise<HealthRun>, input: PrivateReplicaDeliveryInput, config: IdentityReplicaConfig, current: () => boolean) {
  const module = await health()
  const message = await module.recordReplicaHealth(config, input.state.statuses, async () => {
    if (config.removalPending) throw new Error("Private connection removal is pending")
    try { return await (await input.replica(config)).sync() }
    catch (cause) {
      if (current() && requiresRustyPermissionMigration(cause)) input.state.profilePermissionUpdates.value = [...new Set([...input.state.profilePermissionUpdates.value, config.origin])]
      throw cause
    }
  }, current, input.state.deviceSyncIssues)
  return message && `Profile (${new URL(config.origin).host}): ${message}`
}
