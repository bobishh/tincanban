import type { BlindReplicaConfig } from "../../product-replica/config"
export type BoardReplicaRead = { phase: "checked"; checkedAt: number } | { phase: "catching-up" | "unavailable" }
export type BoardFreshness = BoardReplicaRead | { phase: "unknown" | "checking" | "overdue" }
export type ReplicaHealth = { phase: "syncing" | "catching-up" | "synced" | "paused" | "error"; lastSyncedAt?: number; retrying?: boolean;
  error?: string; errorKind?: "unavailable" | "timeout" | "server" | "access" | "response" }
export type ConnectionPresence = "connected" | "reconnecting" | "offline" | "empty"
export const replicaConfirmationLifetime = 45_000
export const replicaKey = (config: Pick<BlindReplicaConfig, "origin" | "scopeId">) => `${config.origin}/${config.scopeId}`
export const syncTime = (timestamp: number) => new Date(timestamp).toLocaleTimeString()
const failureStatus = { unavailable: "Unavailable", timeout: "Timed out", server: "Server error",
  access: "Access required", response: "Response rejected" } satisfies Record<NonNullable<ReplicaHealth["errorKind"]>, string>

export function replicaStatus(config: Pick<BlindReplicaConfig, "removalPending">, health: ReplicaHealth | undefined, now: number): string {
  if (config.removalPending) return "Removal pending"
  if (!health) return "Not checked"
  if (health.phase === "syncing") return "Syncing"
  if (health.phase === "catching-up") return "Catching up"
  if (health.phase === "paused") return "Sync paused"
  if (health.phase === "error") return failureStatus[health.errorKind ?? "unavailable"]
  return health.lastSyncedAt && now - health.lastSyncedAt <= replicaConfirmationLifetime ? "Synced" : "Check overdue"
}

export function replicationPresence(device: ConnectionPresence, configs: BlindReplicaConfig[], health: Record<string, ReplicaHealth>, workspaceId: string, now: number, networkOnline = true): ConnectionPresence {
  const active = configs.filter(config => config.workspaceId === workspaceId && !config.removalPending)
  if (!networkOnline) return active.length || device !== "empty" ? "offline" : "empty"
  if (device === "connected") return device
  const confirmedPoll = active.some(config => {
    const state = health[replicaKey(config)]
    return state?.phase === "syncing" && !!state.lastSyncedAt && now - state.lastSyncedAt <= replicaConfirmationLifetime
  })
  const states = active.map(config => replicaStatus(config, health[replicaKey(config)], now))
  if (!states.length) return device
  if (confirmedPoll || states.includes("Synced")) return "connected"
  if (device === "reconnecting" || active.some(config => health[replicaKey(config)]?.retrying) ||
      states.some(state => state === "Syncing" || state === "Catching up" || state === "Not checked")) return "reconnecting"
  return "offline"
}

export function replicationSummary(configs: BlindReplicaConfig[], health: Record<string, ReplicaHealth>, workspaceId: string, now: number): string {
  const selected = configs.filter(config => config.workspaceId === workspaceId)
  return selected.map(config => {
    const state = health[replicaKey(config)]
    const status = replicaStatus(config, state, now)
    const label = status === "Synced" ? `synced at ${syncTime(state!.lastSyncedAt!)}` : status.toLowerCase()
    const name = selected.length > 1 ? `Rusty (${new URL(config.origin).host})` : "Rusty"
    return `${name} ${label}`
  }).join("; ")
}
