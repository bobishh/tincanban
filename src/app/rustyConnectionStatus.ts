import { deviceSyncIssue, replicaKey, replicaStatus, type ReplicaHealth } from "./rusty/replicationHealth"

type Connection = { origin: string; scopeId: string; removalPending?: boolean }
type BoardConnection = Connection & { workspaceId: string; boardAccess?: unknown }
export type RustyConnectionState = {
  origin: string
  status: string
  lastSyncedAt?: number
  profileSyncedAt?: number
  errors: string[]
}

const priority = ["Removal pending", "Access required", "Response rejected", "Server error", "Timed out", "Unavailable", "Device error",
  "Setup required", "Not connected", "Not checked", "Awaiting confirmation", "Catching up", "Check overdue", "Synced"]

/** One server indicator; every required delivery must confirm before it says Synced. */
export function rustyConnectionStates(boards: readonly BoardConnection[], identity: readonly Connection[],
  health: Record<string, ReplicaHealth>, workspaceId: string, owner: boolean, now: number): RustyConnectionState[] {
  const selected = boards.filter(config => config.workspaceId === workspaceId)
  const origins = [...new Set([...selected, ...(owner ? identity : [])].map(config => config.origin))]
  return origins.map(origin => {
    const board = selected.filter(config => config.origin === origin)
    const privateDelivery = owner && !board.some(config => config.boardAccess)
      ? identity.filter(config => config.origin === origin) : []
    const configs = [...board, ...privateDelivery]
    const states = configs.map(config => replicaStatus(config, health[replicaKey(config)], now))
    if (!board.length) states.push("Not connected")
    else if (owner && !board.some(config => config.boardAccess) && !privateDelivery.length) states.push("Setup required")
    const lastSyncedAt = board.length === 1 ? health[replicaKey(board[0]!)]?.lastSyncedAt : undefined
    const profileSyncedAt = privateDelivery.length === 1 ? health[replicaKey(privateDelivery[0]!)]?.lastSyncedAt : undefined
    const errors = [...new Set(configs.flatMap(config => {
      const state = health[replicaKey(config)]
      const scope = privateDelivery.includes(config) ? "Profile" : "Board"
      if (state?.phase === "paused") return [deviceSyncIssue(scope)]
      return state?.error ? [`${scope}: ${state.error}`] : []
    }))]
    const status = priority.find(status => states.includes(status)) ?? "Not checked"
    return { origin, status: states.includes("Synced") && errors.length && status !== "Removal pending" ? "Partial sync" : status,
      lastSyncedAt, profileSyncedAt, errors }
  })
}
