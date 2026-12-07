import { readFile } from "node:fs/promises"
import { afterEach, beforeAll, expect, test, vi } from "vitest"
import { change, init, save, load, getChangesMetaSince, initializeWasm } from "@automerge/automerge/slim"
import { assertWorkspaceWritesAllowed } from "../stateWorkspaceWriteGuard"
import { checkpointHooks } from "./blindCheckpointAdmission"
import { checkpointAdmissionReady } from "./historyCheckpointSource"
import { readReplicaWriterUpgrade } from "./privateReplicaRepository"
import type { BlindReplicaConfig } from "./blindReplication"
import { stateRuntime } from "../stateContext"
import { defaultStorage } from "../storage"
import type { StoredCausalEvidence } from "../storageJournal"
import type { useTincanban } from "../state"
vi.mock("../stateWorkspaceWriteGuard", () => ({ assertWorkspaceWritesAllowed: vi.fn(async () => {}) }))
vi.mock("./privateReplicaRepository", () => ({ readReplicaWriterUpgrade: vi.fn(async () => undefined) }))
beforeAll(async () => { await initializeWasm(new Uint8Array(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"))) })
afterEach(() => { vi.restoreAllMocks(); stateRuntime.ready.value = false; stateRuntime.pendingWrites = 0 })

function fixture() {
  const raw = change(init<{ id: string; ownerPersonId: string; title: string }>(), value => { value.id = "board"; value.ownerPersonId = "owner"; value.title = "Complete history" })
  const evidence: StoredCausalEvidence = { bytes: save(raw), decisions: getChangesMetaSince(raw, []).map(value => ({ hash: value.hash, status: { type: "admitted", role: "owner" } })) }
  vi.spyOn(defaultStorage, "loadCausalEvidence").mockImplementation(async () => evidence)
  stateRuntime.ready.value = true
  const doc = { id: "board", ownerPersonId: "owner" }
  const app = { getCurrentProfile: () => ({ identity: { personId: "owner" } }), getActiveDoc: () => doc,
    readWorkspaceDoc: vi.fn(async () => doc), causalReviewError: { value: "" } } as unknown as ReturnType<typeof useTincanban>
  return { raw, evidence, app }
}

test("Given a complete durable admitted raw journal, checkpoint admission permits only a snapshot covering that causal history", async () => {
  const { evidence, app } = fixture()
  expect(await checkpointAdmissionReady(app, "board", evidence.bytes)).toBe(true)
  expect(app.readWorkspaceDoc).not.toHaveBeenCalled()
  expect(await checkpointAdmissionReady(app, "board", save(init()))).toBe(false)
  evidence.decisions = []
  expect(await checkpointAdmissionReady(app, "board")).toBe(false)
})

test("Dismissed or resolved quarantined history and pending history remain retention blockers", async () => {
  const { evidence, app } = fixture()
  const hash = evidence.decisions[0]!.hash
  evidence.dismissedHashes = [hash]
  evidence.resolvedReviews = [{ sourceHash: hash, authorizedChangeHash: "replacement" }]
  for (const type of ["pending", "quarantined"] as const) {
    evidence.decisions[0] = { hash, status: { type, reason: "Unadmitted branch" } }
    expect(await checkpointAdmissionReady(app, "board")).toBe(false)
  }
})

test("Given retained snapshots with unadmitted history, when Rusty polls again, then keep the archive without reopening the same durable journal", async () => {
  const { evidence, app } = fixture()
  const original = evidence.decisions[0]!
  evidence.decisions[0] = { hash: original.hash, status: { type: "quarantined", reason: "Unadmitted branch" } }
  const historyReads = vi.mocked(defaultStorage.loadCausalEvidence)
  let revision = "blocked-checkpoint-before-admission"
  vi.spyOn(defaultStorage, "readWorkspaceRevision").mockImplementation(async () => revision)
  const { checkpointAllowed } = checkpointHooks(app, { workspaceId: "board" } as BlindReplicaConfig, () => {})

  for (let poll = 0; poll < 6; poll++) expect(await checkpointAllowed!()).toBe(false)
  expect(historyReads).toHaveBeenCalledOnce()

  evidence.decisions[0] = original
  revision = "blocked-checkpoint-after-admission"
  expect(await checkpointAllowed!()).toBe(true)
  expect(await checkpointAllowed!()).toBe(true)
  expect(historyReads).toHaveBeenCalledTimes(3)
})

test("Local writes still in flight and changed ownership prevent checkpoint deletion", async () => {
  const { app } = fixture()
  stateRuntime.pendingWrites = 1
  expect(await checkpointAdmissionReady(app, "board")).toBe(false)
  stateRuntime.pendingWrites = 0
  Object.assign(app.getActiveDoc()!, { ownerPersonId: "other" })
  expect(await checkpointAdmissionReady(app, "board")).toBe(false)
})

test("Given a checkpoint check in flight, when the durable revision changes, then retry against current evidence", async () => {
  const { evidence, app } = fixture()
  let revision = "before-worker"
  vi.spyOn(defaultStorage, "readWorkspaceRevision").mockImplementation(async () => revision)
  vi.mocked(defaultStorage.loadCausalEvidence).mockImplementationOnce(async () => {
    revision = "after-worker"
    return evidence
  })

  expect(await checkpointAdmissionReady(app, "board", evidence.bytes)).toBe(false)
  expect(await checkpointAdmissionReady(app, "board", evidence.bytes)).toBe(true)
})

test("Given an inactive board, the checkpoint worker checks ownership of the stored admitted document", async () => {
  const { evidence, app } = fixture()
  vi.spyOn(app, "getActiveDoc").mockReturnValue(null)
  vi.spyOn(defaultStorage, "loadWorkspaceDoc").mockImplementation(async () => ({
    doc: load(evidence.bytes), heads: [],
  }))
  expect(await checkpointAdmissionReady(app, "board")).toBe(true)
  expect(app.readWorkspaceDoc).not.toHaveBeenCalled()

  vi.mocked(defaultStorage.loadWorkspaceDoc).mockResolvedValue(null)
  expect(await checkpointAdmissionReady(app, "board")).toBe(false)
})

test("Pending ownership confirmation blocks cleanup without making ordinary replication unavailable", async () => {
  const { app } = fixture()
  vi.mocked(assertWorkspaceWritesAllowed).mockRejectedValueOnce(new Error("Ownership transfer awaiting confirmation"))
  expect(await checkpointAdmissionReady(app, "board")).toBe(false)
})

test("Given locally active storage policy but unfinished automation confirmation, when considering destructive checkpoint cleanup, then defer deletion until maintenance finishes", async () => {
  const { app } = fixture()
  vi.mocked(readReplicaWriterUpgrade).mockResolvedValueOnce({ localActivated: true } as never)
  const hooks = checkpointHooks(app, { workspaceId: "board" } as BlindReplicaConfig, () => {})
  expect(await hooks.checkpointAllowed!()).toBe(false)
  expect(await hooks.checkpointAllowed!()).toBe(true)
})
