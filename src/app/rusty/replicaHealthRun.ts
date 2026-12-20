import { isRustyRequestFailure, ReplicaProgressConflictError } from "./replicationErrors"
import type { Ref } from "vue"
import type { PrivateReplicaConfig } from "../../product-replica/config"
import { deviceSyncIssue, replicaKey, type ReplicaHealth } from "./replicationHealth"
import { traceDiagnosticOperation } from "../../diagnostics/telemetry"
import { meshTrace } from "../../diagnostics/meshTrace"

export async function recordReplicaHealth(config: PrivateReplicaConfig, statuses: Ref<Record<string, ReplicaHealth>>,
  operation: () => Promise<boolean | void>, isCurrent: () => boolean,
  deviceIssues?: Ref<Record<string, string>>): Promise<string | undefined> {
  const key = replicaKey(config)
  const lastSyncedAt = beginReplicaCheck(statuses, key)
  try {
    const caughtUp = await traceDiagnosticOperation("rusty.sync", {
      "workspace.id": "workspaceId" in config ? config.workspaceId : "",
      "sync.scope.kind": config.purpose ?? "workspace", "server.address": new URL(config.origin).host,
    }, () => retryReplicaSync(operation))
    if (!isCurrent() || config.removalPending) return
    if (caughtUp !== false && deviceIssues && key in deviceIssues.value) {
      const next = { ...deviceIssues.value }
      delete next[key]
      deviceIssues.value = next
    }
    statuses.value = { ...statuses.value, [key]: caughtUp === false
      ? { phase: "catching-up", lastSyncedAt, lastResponseAt: statuses.value[key]?.lastResponseAt }
      : { phase: "synced", lastSyncedAt: Date.now() } }
  } catch (cause) {
    if (!isCurrent()) return
    return recordReplicaFailure(config, statuses, cause, lastSyncedAt, deviceIssues)
  }
}

function beginReplicaCheck(statuses: Ref<Record<string, ReplicaHealth>>, key: string): number | undefined {
  const previous = statuses.value[key]
  const lastSyncedAt = previous?.lastSyncedAt
  const lastResponseAt = previous?.phase === "synced" ? lastSyncedAt : previous?.lastResponseAt
  statuses.value = { ...statuses.value, [key]: previous?.phase === "error" || previous?.phase === "paused"
    ? { ...previous, retrying: true }
    : previous?.phase === "catching-up" ? previous : { phase: "syncing", lastSyncedAt, lastResponseAt } }
  return lastSyncedAt
}
function recordReplicaFailure(config: PrivateReplicaConfig, statuses: Ref<Record<string, ReplicaHealth>>,
  cause: unknown, lastSyncedAt: number | undefined, deviceIssues?: Ref<Record<string, string>>): string | undefined {
  const key = replicaKey(config)
  if (isRustyRequestFailure(cause)) {
    const status = "status" in cause && typeof cause.status === "number" ? cause.status : undefined
    const failure = connectionFailure(cause, status)
    meshTrace("rusty.sync.failed", { workspaceId: "workspaceId" in config ? config.workspaceId : "",
      scopeKind: config.purpose ?? "workspace", errorKind: failure.errorKind, status }, "warn")
    statuses.value = { ...statuses.value, [key]: { phase: "error", lastSyncedAt, ...failure } }
    return failure.error
  }
  meshTrace("replication.device.scope.failed", { workspaceId: "workspaceId" in config ? config.workspaceId : "",
    reason: cause instanceof Error ? cause.message : String(cause) }, "warn", cause)
  statuses.value = { ...statuses.value, [key]: { phase: "paused", lastSyncedAt, lastResponseAt: statuses.value[key]?.lastResponseAt } }
  if (deviceIssues) deviceIssues.value = { ...deviceIssues.value,
    [key]: deviceSyncIssue(config.purpose === "identity" ? "Profile" : "Board") }
}

async function retryReplicaSync(operation: () => Promise<boolean | void>): Promise<boolean | void> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation() }
    catch (cause) { if (!(cause instanceof ReplicaProgressConflictError) || attempt >= 2) throw cause }
  }
}

function connectionFailure(cause: Error, status: number | undefined): Required<Pick<ReplicaHealth, "error" | "errorKind">> {
  if (status === 401 || status === 403) return { errorKind: "access", error: "Rusty access needs attention. Check device access." }
  if (cause.name === "TimeoutError" || cause.cause instanceof Error && cause.cause.name === "TimeoutError") {
    return { errorKind: "timeout", error: "A Rusty request timed out. Retry sync." }
  }
  if (status !== undefined) return status < 500
    ? { errorKind: "response", error: "Rusty response could not be accepted. Retry sync." }
    : { errorKind: "server", error: `Rusty returned HTTP ${status}. Retry sync.` }
  return { errorKind: "unavailable", error: "Rusty connection unavailable. Retry sync." }
}
