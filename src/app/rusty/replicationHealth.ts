import type { BlindReplicaConfig } from "../../product-replica/config"
export type BoardReplicaRead = { phase: "checked"; checkedAt: number } | { phase: "catching-up" | "unavailable" }
export type BoardFreshness = BoardReplicaRead | { phase: "unknown" | "checking" | "overdue" }
export type ReplicaHealth = { phase: "syncing" | "catching-up" | "synced" | "paused" | "error"; lastSyncedAt?: number; lastResponseAt?: number; retrying?: boolean;
  error?: string; errorKind?: "unavailable" | "timeout" | "server" | "access" | "response" }
export type ConnectionPresence = "connected" | "reconnecting" | "offline" | "empty"
const replicaConfirmationLifetime = 45_000
export const replicaKey = (config: Pick<BlindReplicaConfig, "origin" | "scopeId">) => `${config.origin}/${config.scopeId}`
export const syncTime = (timestamp: number) => new Date(timestamp).toLocaleTimeString()
const failureStatus = { unavailable: "Unavailable", timeout: "Timed out", server: "Server error",
  access: "Access required", response: "Response rejected" } satisfies Record<NonNullable<ReplicaHealth["errorKind"]>, string>

export function deviceSyncIssue(scope?: "Board" | "Profile"): string {
  return `${scope ? scope + " sync" : "Sync"} failed on this device. Changes are saved locally. Tincanban will retry automatically.`
}

export function lastConfirmedSync(health: ReplicaHealth | undefined): number | undefined {
  if (health?.phase === "synced" || health?.phase === "syncing") return health.lastSyncedAt
}

export function isRecent(timestamp: number | undefined, now: number): timestamp is number {
  return timestamp !== undefined && now - timestamp <= replicaConfirmationLifetime
}

export function replicaStatus(config: Pick<BlindReplicaConfig, "removalPending">, health: ReplicaHealth | undefined, now: number): string {
  if (config.removalPending) return "Removal pending"
  if (!health) return "Not checked"
  if (health.phase === "syncing" && health.lastSyncedAt === undefined) return "Awaiting confirmation"
  if (health.phase === "catching-up") return "Catching up"
  if (health.phase === "paused") return "Device error"
  if (health.phase === "error") return failureStatus[health.errorKind ?? "unavailable"]
  return isRecent(health.lastSyncedAt, now) ? "Synced" : "Check overdue"
}

export function replicationPresence(device: ConnectionPresence, configs: BlindReplicaConfig[], health: Record<string, ReplicaHealth>, workspaceId: string, now: number, networkOnline = true): ConnectionPresence {
  const active = configs.filter(config => config.workspaceId === workspaceId && !config.removalPending)
  if (!networkOnline) return active.length || device !== "empty" ? "offline" : "empty"
  if (device === "connected") return device
  const states = active.map(config => health[replicaKey(config)])
  if (!states.length) return device
  // A successful board request proves connectivity even if local processing is incomplete.
  if (states.some(state => {
    if (!state || state.phase === "error") return false
    return isRecent(state.lastResponseAt ?? lastConfirmedSync(state), now)
  })) return "connected"
  if (device === "reconnecting" || states.some(state => !state || state.retrying ||
      state.phase === "syncing" || state.phase === "catching-up")) return "reconnecting"
  return "offline"
}

export function replicationSummary(configs: BlindReplicaConfig[], health: Record<string, ReplicaHealth>, workspaceId: string, now: number): string {
  const selected = configs.filter(config => config.workspaceId === workspaceId)
  return selected.map(config => {
    const state = health[replicaKey(config)]
    const status = replicaStatus(config, state, now)
    const label = status === "Device error" ? "board sync failed on this device"
      : status === "Synced" ? `synced at ${syncTime(state!.lastSyncedAt!)}` : status.toLowerCase()
    const name = selected.length > 1 ? `Rusty (${new URL(config.origin).host})` : "Rusty"
    return `${name} ${label}`
  }).join("; ")
}
