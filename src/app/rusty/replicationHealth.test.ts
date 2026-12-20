import { expect, test } from "vitest"
import type { BlindReplicaConfig, IdentityReplicaConfig } from "../../product-replica/config"
import { replicaKey, replicaStatus, replicationPresence, type ReplicaHealth } from "./replicationHealth"
import { rustyConnectionStates } from "../rustyConnectionStatus"
const board = { origin: "https://rusty.example", scopeId: "one", workspaceId: "board" } as BlindReplicaConfig
const other = { ...board, scopeId: "two", workspaceId: "other" }
const now = 100_000
const healthy: ReplicaHealth = { phase: "synced", lastSyncedAt: now - 1000 }

test("Given offline devices and a confirmed Rusty pass, then board status is connected", () => {
 expect(replicationPresence("offline", [board], { [replicaKey(board)]: healthy }, "board", now)).toBe("connected")
 expect(replicaStatus(board, healthy, now)).toBe("Synced")
})
test("Given saved Rusty settings, when no pass was confirmed, then no connected claim is shown", () => {
 expect(replicaStatus(board, undefined, now)).toBe("Not checked")
 expect(replicationPresence("offline", [board], {}, "board", now)).toBe("reconnecting")
})
test("Given a recent board confirmation, when an ordinary poll runs, then presence stays connected without hiding pending, failed or overdue sync", () => {
 const polling: ReplicaHealth = { ...healthy, phase: "syncing" }
 expect(replicaStatus(board, polling, now)).toBe("Synced")
 expect(replicaStatus(board, { phase: "syncing" }, now)).toBe("Awaiting confirmation")
 expect(replicaStatus(board, polling, now + 60_000)).toBe("Check overdue")
 expect(replicationPresence("offline", [board], { [replicaKey(board)]: polling }, "board", now)).toBe("connected")
 expect(replicationPresence("offline", [board], { [replicaKey(board)]: polling }, "board", now + 60_000)).toBe("reconnecting")
 for (const phase of ["paused", "error", "catching-up"] as const) {
  expect(replicationPresence("offline", [board], { [replicaKey(board)]: { ...healthy, phase } }, "board", now)).not.toBe("connected")
 }
})
test("Given Rusty replied a minute after the last sync, when delivery is incomplete, then show connectivity separately from delivery", () => {
 for (const phase of ["paused", "catching-up"] as const) {
  const state = { phase, lastSyncedAt: now - 60_000, lastResponseAt: now }
  const states = { [replicaKey(board)]: state }
  expect(replicationPresence("offline", [board], states, "board", now)).toBe("connected")
  expect(replicationPresence("offline", [board], states, "board", now, false)).toBe("offline")
  expect(replicationPresence("offline", [board], states, "board", now + 60_000)).not.toBe("connected")
  expect(replicaStatus(board, state, now)).toBe(phase === "paused" ? "Device error" : "Catching up")
 }
})
test("Given two boards, when only the other board fails, then active board retains its confirmed status", () => {
 const states = { [replicaKey(board)]: healthy, [replicaKey(other)]: { phase: "error", error: "Server unavailable" } as ReplicaHealth }
 expect(replicationPresence("offline", [board, other], states, "board", now)).toBe("connected")
 expect(replicationPresence("empty", [board, other], states, "other", now)).toBe("offline")
 expect(replicationPresence("empty", [board, other], states, "unconfigured", now)).toBe("empty")
 expect(replicationPresence("connected", [board, other], states, "other", now)).toBe("connected")
})
test("Given a prior successful sync, when a request fails or confirmation expires, then status stops claiming healthy", () => {
 expect(replicaStatus(board, { ...healthy, phase: "error", error: "Offline" }, now)).toBe("Unavailable")
 expect(replicaStatus(board, healthy, now + 60_000)).toBe("Check overdue")
 expect(replicationPresence("empty", [board], { [replicaKey(board)]: healthy }, "board", now + 60_000)).toBe("offline")
 expect(replicaStatus({ ...board, removalPending: true }, healthy, now)).toBe("Removal pending")
 expect(replicationPresence("offline", [{ ...board, removalPending: true }], { [replicaKey(board)]: healthy }, "board", now)).toBe("offline")
 expect(replicaStatus(board, { ...healthy, phase: "catching-up" }, now)).toBe("Catching up")
 expect(replicationPresence("offline", [board], { [replicaKey(board)]: { ...healthy, phase: "catching-up" } }, "board", now)).toBe("reconnecting")
})

const personal = { origin: board.origin, scopeId: "person-scope", personId: "person-1", purpose: "identity" } as IdentityReplicaConfig

test("Given a synced board and no personal Rusty scope, when server status is shown, then setup remains required", () => {
 const rows = rustyConnectionStates([board], [], { [replicaKey(board)]: healthy }, "board", true, now)
 expect(rows).toMatchObject([{ origin: board.origin, status: "Setup required" }])
})

test("Given board and profile scopes on one Rusty origin, when only board has a successful pass, then profile is not called synced", () => {
 const rows = rustyConnectionStates([board], [personal], { [replicaKey(board)]: healthy }, "board", true, now)
 expect(rows).toHaveLength(1)
 expect(rows[0].status).toBe("Not checked")
})

test("Given a personal scope, when its pass fails or expires, then the single server status reports the delivery failure", () => {
 expect(rustyConnectionStates([board], [personal], { [replicaKey(personal)]: { phase: "error", error: "offline" } }, "board", true, now)[0])
   .toMatchObject({ status: "Unavailable", errors: ["Profile: offline"] })
 expect(rustyConnectionStates([board], [personal], { [replicaKey(personal)]: healthy, [replicaKey(board)]: healthy }, "board", true, now + 60_000)[0].status)
   .toBe("Check overdue")
 expect(rustyConnectionStates([board], [{ ...personal, removalPending: true }], { [replicaKey(personal)]: healthy }, "board", true, now)[0].status)
   .toBe("Removal pending")
})
