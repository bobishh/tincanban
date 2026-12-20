import { ref } from "vue"
import { expect, test } from "vitest"
import { RustyResponseError } from "@meta-uber/mesh-replication/rusty-replica"
import { recordReplicaHealth } from "./replicaHealthRun"
import { replicaKey, replicaStatus, replicationPresence, type ReplicaHealth } from "./replicationHealth"
import type { BlindReplicaConfig } from "../../product-replica/config"
import { clearMeshTrace, meshTraceSnapshot } from "../../diagnostics/meshTrace"

const config = { origin: "https://rusty.example", scopeId: "scope", workspaceId: "board" } as BlindReplicaConfig

test("Given a local replica failure, when sync pauses, then retain its cause in bounded diagnostics", async () => {
  clearMeshTrace()
  await recordReplicaHealth(config, ref({}), async () => { throw new Error("Local replica admission failed") }, () => true)
  expect(meshTraceSnapshot()).toContainEqual(expect.objectContaining({ event: "replication.device.scope.failed",
    reason: "Local replica admission failed", workspaceId: "board" }))
})

test("Given a visible device sync problem, when a background retry is pending or still catching up, then retain the problem until synchronization succeeds", async () => {
  const statuses = ref<Record<string, ReplicaHealth>>({})
  const key = replicaKey(config)
  const issues = ref<Record<string, string>>({ [key]: "Saved changes need retry" })
  let started!: () => void
  let finish!: (value: boolean) => void
  const began = new Promise<void>(resolve => { started = resolve })
  const completion = new Promise<boolean>(resolve => { finish = resolve })
  const retry = recordReplicaHealth(config, statuses, async () => { started(); return completion }, () => true, issues)
  await began
  const duringRetry = issues.value[key]
  finish(false)
  await retry
  expect(duringRetry).toBe("Saved changes need retry")
  expect(issues.value[key]).toBe("Saved changes need retry")
  await recordReplicaHealth(config, statuses, async () => true, () => true, issues)
  expect(issues.value).toEqual({})
})

test("Given a local persistence error, when sync stops, then report a device problem without blaming Rusty or exposing its exception", async () => {
  const statuses = ref<Record<string, ReplicaHealth>>({})
  const issues = ref<Record<string, string>>({})
  const message = await recordReplicaHealth(config, statuses, async () => {
    throw new Error("Replica progress generation changed during persistence")
  }, () => true, issues)
  expect(message).toBeUndefined()
  expect(replicaStatus(config, statuses.value[replicaKey(config)], Date.now())).toBe("Device error")
  expect(statuses.value[replicaKey(config)]?.error).toBeUndefined()
  expect(issues.value[replicaKey(config)]).toBe("Board sync failed on this device. Changes are saved locally. Tincanban will retry automatically.")
})

test("Given an actual transport failure, when sync stops, then show a safe server error without exposing raw transport details", async () => {
  const { rustyRequestFailure } = await import("./replicationErrors")
  const statuses = ref<Record<string, ReplicaHealth>>({})
  const issues = ref<Record<string, string>>({})
  await recordReplicaHealth(config, statuses, async () => { throw rustyRequestFailure(new Error("raw-private-detail")) }, () => true, issues)
  expect(statuses.value[replicaKey(config)]).toMatchObject({ phase: "error", error: "Rusty connection unavailable. Retry sync." })
  expect(issues.value).toEqual({})
})

test("Given Rusty replies with a server error, when sync reports it, then show the HTTP failure without calling the connection unavailable", async () => {
  const { isRustyRequestFailure } = await import("./replicationErrors")
  const responseFailure = new RustyResponseError("Rusty returned HTTP 503", { status: 503 })
  expect(isRustyRequestFailure(responseFailure)).toBe(true)
  expect(isRustyRequestFailure(new Error("Rusty receipt signature invalid"))).toBe(false)

  const statuses = ref<Record<string, ReplicaHealth>>({})
  const issues = ref<Record<string, string>>({})
  await recordReplicaHealth(config, statuses, async () => { throw responseFailure }, () => true, issues)
  expect(statuses.value[replicaKey(config)]).toMatchObject({ phase: "error", error: "Rusty returned HTTP 503. Retry sync." })
  expect(replicaStatus(config, statuses.value[replicaKey(config)], Date.now())).toBe("Server error")
  expect(issues.value).toEqual({})
})

test("Given Rusty sync times out, when reporting failure, then distinguish that timeout from a network connection failure", async () => {
  const { rustyRequestFailure } = await import("./replicationErrors")
  const statuses = ref<Record<string, ReplicaHealth>>({})
  clearMeshTrace()
  await recordReplicaHealth(config, statuses, async () => {
    throw rustyRequestFailure(new DOMException("Private request details", "TimeoutError"))
  }, () => true)
  expect(statuses.value[replicaKey(config)]).toMatchObject({ phase: "error", error: "A Rusty request timed out. Retry sync." })
  expect(replicaStatus(config, statuses.value[replicaKey(config)], Date.now())).toBe("Timed out")
  expect(meshTraceSnapshot()).toContainEqual(expect.objectContaining({
    event: "rusty.sync.failed", workspaceId: "board", errorKind: "timeout",
  }))
  expect(JSON.stringify(meshTraceSnapshot())).not.toContain("Private request details")
})

test("Given a visible Rusty timeout, when a retry waits for inventory, then keep the timeout until the retry returns", async () => {
  const key = replicaKey(config)
  const statuses = ref<Record<string, ReplicaHealth>>({ [key]: { phase: "error", errorKind: "timeout",
    error: "A Rusty request timed out. Retry sync.", lastSyncedAt: Date.now() } })
  const inventory = Promise.withResolvers<boolean>()
  const retry = recordReplicaHealth(config, statuses, () => inventory.promise, () => true)
  const pendingStatus = replicaStatus(config, statuses.value[key], Date.now())
  const pendingPresence = replicationPresence("offline", [config], statuses.value, config.workspaceId, Date.now())
  inventory.resolve(true)
  await retry
  expect(pendingStatus).toBe("Timed out")
  expect(pendingPresence).toBe("reconnecting")
  expect(replicaStatus(config, statuses.value[key], Date.now())).toBe("Synced")
})

test("Given a competing writer commits first, when the sync operation rereads durable progress, then retry safely and clear the device issue", async () => {
  const { ReplicaProgressConflictError } = await import("./replicationErrors")
  const statuses = ref<Record<string, ReplicaHealth>>({})
  const issues = ref<Record<string, string>>({ [replicaKey(config)]: "old problem" })
  let attempts = 0
  await recordReplicaHealth(config, statuses, async () => {
    if (++attempts === 1) throw new ReplicaProgressConflictError()
    return true
  }, () => true, issues)
  expect(attempts).toBe(2)
  expect(statuses.value[replicaKey(config)]?.phase).toBe("synced")
  expect(issues.value).toEqual({})
})

test("Given contention continues, when sync retries its durable state, then bound retries and retain a device issue without claiming Rusty unavailable", async () => {
  const { ReplicaProgressConflictError } = await import("./replicationErrors")
  const statuses = ref<Record<string, ReplicaHealth>>({})
  const issues = ref<Record<string, string>>({})
  let attempts = 0
  await recordReplicaHealth(config, statuses, async () => { attempts++; throw new ReplicaProgressConflictError() }, () => true, issues)
  expect(attempts).toBe(3)
  expect(statuses.value[replicaKey(config)]?.phase).toBe("paused")
  expect(issues.value[replicaKey(config)]).toContain("on this device")
})

test("Given Rusty denies access, when sync reports the HTTP response, then request access without declaring the server unavailable", async () => {
  const { rustyRequestFailure } = await import("./replicationErrors")
  const statuses = ref<Record<string, ReplicaHealth>>({})
  await recordReplicaHealth(config, statuses, async () => { throw rustyRequestFailure(new Error("private-access-detail"), 403) }, () => true)
  expect(replicaStatus(config, statuses.value[replicaKey(config)], Date.now())).toBe("Access required")
  expect(statuses.value[replicaKey(config)]?.error).toBe("Rusty access needs attention. Check device access.")
})

test("Given a local failure after a successful board request, when another poll starts, then retain connectivity and the failure until recovery", async () => {
  const key = replicaKey(config)
  const now = Date.now()
  const statuses = ref<Record<string, ReplicaHealth>>({ [key]: { phase: "synced", lastSyncedAt: now } })
  await recordReplicaHealth(config, statuses, async () => { throw new Error("Local read failed") }, () => true)
  const retry = Promise.withResolvers<boolean>()
  const run = recordReplicaHealth(config, statuses, () => retry.promise, () => true)
  try {
    expect(replicationPresence("offline", [config], statuses.value, config.workspaceId, now)).toBe("connected")
    expect(replicaStatus(config, statuses.value[key], now)).toBe("Device error")
  } finally { retry.resolve(true); await run }
  expect(replicaStatus(config, statuses.value[key], now)).toBe("Synced")
})
