import { createReplicaDelivery, type DeliveryJob, type DeliverySession } from "./replicaDelivery"
import { reportDeviceSyncProblem, type PrivateReplicationState } from "./privateReplicationState"
import type { createPrivateReplicaRuntime } from "./privateReplicaLoop"
import type { recordReplicaHealth } from "./replicaHealthRun"
import { requiresRustyPermissionMigration } from "./rustyPermissionMigration"
import { toRaw, type Ref } from "vue"
import type { useTincanban } from "../../state"
import type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig } from "../../product-replica"
import { replicaKey, type ReplicaHealth } from "./replicationHealth"
import { getPrivateReplicaConfigurations, getPrivateReplicaConflictSummaries, type PrivateReplicaConflictSummary } from "./privateReplicaRepository"
import { provisionIdentityReplicas } from "./provisionIdentityReplicas"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import { defaultStorage } from "../../storage"
import type { BoardReplicaRead } from "./replicationHealth"
import { privateReplicaOperationKey } from "./privateReplicaBinding"

type Replica = { sync: (observeRead?: (result: BoardReplicaRead) => void) => Promise<boolean | void> }
export type PrivateReplicaCache = Map<string, { binding: string; ready: Promise<Replica> }>
type Session = { owner: string; epoch?: number; guard: () => void;
  cache: PrivateReplicaCache }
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

export async function reloadPrivateReplicas(owner: string, state: State, cache: PrivateReplicaCache, isCurrent: () => boolean): Promise<void> {
  const root = await defaultStorage.loadPersonalRootForIdentity(owner)
  const saved = (await getPrivateReplicaConfigurations(owner)).filter(config => config.purpose === "identity" ||
    root?.identity.personId !== owner || !root.workspaces[config.workspaceId]?.forgotten)
  const conflicts = await getPrivateReplicaConflictSummaries(owner)
  if (!isCurrent()) return
  const previous = new Map([...state.configs.value, ...state.identityConfigs.value].map(config =>
    [replicaKey(config), privateReplicaOperationKey(owner, null, config)]))
  state.configs.value = saved.filter((config): config is BlindReplicaConfig => config.purpose !== "identity")
  state.identityConfigs.value = saved.filter((config): config is IdentityReplicaConfig => config.purpose === "identity")
  if (state.preferenceConflicts) state.preferenceConflicts.value = conflicts
  const keys = new Set(saved.map(replicaKey))
  for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key)
  if (state.deviceSyncIssues) state.deviceSyncIssues.value = Object.fromEntries(Object.entries(state.deviceSyncIssues.value).filter(([key]) => keys.has(key)))
  const currentBindings = new Map(saved.map(config => [replicaKey(config), privateReplicaOperationKey(owner, null, config)]))
  state.statuses.value = Object.fromEntries(Object.entries(state.statuses.value).filter(([key]) =>
    keys.has(key) && previous.get(key) === currentBindings.get(key)))
  if (state.attachmentCoverage) {
    state.attachmentCoverage.value = Object.fromEntries(Object.entries(state.attachmentCoverage.value).filter(([key]) => keys.has(key)))
  }
}

/** Removal maintenance loads with the connection adapters, independently of local board startup. */
export function forgetPrivateReplica(config: PrivateReplicaConfig, state: State, cache: PrivateReplicaCache) {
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

/** One client and one construction promise per installed credential. */
export async function resolvePrivateReplica(app: ReturnType<typeof useTincanban>, config: PrivateReplicaConfig, session: Session): Promise<Replica> {
  const { cache, guard } = session
  guard()
  const key = replicaKey(config)
  const binding = privateReplicaOperationKey(session.owner, session.epoch ?? null, config)
  const cached = cache.get(key)
  if (cached?.binding === binding) {
    const replica = await cached.ready
    guard()
    return replica
  }

  const credentials = structuredClone(toRaw(config))
  const ready: Promise<Replica> = import("../identity/identityReplicaStore").then(({ createIdentityReplica }) => {
    guard()
    const profile = app.getCurrentProfile()
    if (!profile) throw new Error("Identity unavailable during private replication")
    if (credentials.purpose !== "identity") throw new Error("Workspace delivery uses the workspace engine")
    return createIdentityReplica(credentials, profile, guard)
  })
  cache.set(key, { binding, ready })
  try {
    const replica = await ready
    guard()
    return replica
  } catch (cause) {
    if (cache.get(key)?.ready === ready) cache.delete(key)
    throw cause
  }
}

type HealthRun = { recordReplicaHealth: typeof recordReplicaHealth }

type PrivateReplicaDeliveryInput = {
  state: PrivateReplicationState
  capture: () => DeliverySession
  live: (owner: string, epoch: number) => boolean
  reserved: () => boolean
  replica: ReturnType<typeof createPrivateReplicaRuntime>["replica"]
  reload: (owner: string, epoch: number) => Promise<void>
  provision: (owner: string, epoch: number) => Promise<string[]>
  hasConfiguredWork: () => boolean
}

export function createPrivateReplicaDelivery(input: PrivateReplicaDeliveryInput) {
  const { state } = input
  let recorded: HealthRun | undefined
  const health = async () => {
    recorded ??= await import("./replicaHealthRun")
    return recorded
  }
  const matches = (session: DeliverySession) => input.live(session.owner, session.epoch)
  return createReplicaDelivery({
    capture: input.capture, matches, accessReserved: input.reserved,
    canStart: duringAction => !state.busy.value && !state.archiving.value && (!input.reserved() || duringAction) &&
      matches(input.capture()) && Boolean(input.capture().owner) && input.hasConfiguredWork(),
    backgroundJobs: session => state.identityConfigs.value.map(config =>
      jobFor(config, session, current => readProfile(health, input, config, current))),
    prepare: async () => { await health() },
    reload: session => input.reload(session.owner, session.epoch),
    provision: session => input.provision(session.owner, session.epoch),
    catchingUp: () => state.identityConfigs.value.some(config => state.statuses.value[replicaKey(config)]?.phase === "catching-up"),
    begin: () => { beginDeliveryPass(state) },
    end: () => { state.busy.value = false },
    report: failures => { reportDeliveryPass(state, failures) },
    fail: (cause, session) => { if (matches(session)) reportDeviceSyncProblem(input.state, cause) },
  }, 2)

  function jobFor(config: IdentityReplicaConfig, session: DeliverySession, run: DeliveryJob["run"]): DeliveryJob {
    const key = privateReplicaOperationKey(session.owner, session.epoch, config)
    return {
      key, run,
      available: () => state.identityConfigs.value.some(candidate => privateReplicaOperationKey(session.owner, session.epoch, candidate) === key),
    }
  }
}

function beginDeliveryPass(state: PrivateReplicationState) {
  state.busy.value = true
  state.error.value = ""; state.notice.value = ""
  state.deviceSyncIssues.value = Object.fromEntries(Object.entries(state.deviceSyncIssues.value).filter(([key]) => key !== "session"))
}

function reportDeliveryPass(state: PrivateReplicationState, failures: readonly string[]) {
  if (failures.length) state.error.value = failures.join("; ")
  else if (!Object.keys(state.deviceSyncIssues.value).length) state.notice.value = "Configured encrypted replicas synchronized."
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
