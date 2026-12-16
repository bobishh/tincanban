import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../domain/identity"
import { openWorkspaceJournal, transactionDone, type StoredWorkspaceRevision } from "../storageJournal"
import { ReplicaProgressConflictError } from "./replicationErrors"

const evalSpy = vi.hoisted(() => vi.fn())

vi.mock("./workspaceEngineWorkerClient", () => ({
  evaluateWorkspaceInWorker: evalSpy,
}))

vi.mock("./workspaceEngineJournal", () => ({
  refreshWorkspaceEngineAuthority: vi.fn(async () => undefined),
}))

beforeEach(() => {
  resetIdentityStorageForTest()
  vi.stubGlobal("navigator", { locks: { request: (_name: string, op: () => Promise<unknown>) => op() } })
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  evalSpy.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it("Given continuous revision contention on checkpoint compareAndSet, When the engine transitions, Then bound retries and throw ReplicaProgressConflictError instead of looping forever", async () => {
  const profile = await bootstrapIdentity("Contention owner")
  const workspace = "board-cas-bound"
  const database = await openWorkspaceJournal()
  const writeRow = async (revision: string, bytes: string) => {
    const tx = database.transaction("revisions", "readwrite")
    const done = transactionDone(tx)
    tx.objectStore("revisions").put({
      id: workspace,
      workspaceId: workspace,
      revision,
      workspaceEngine: { authorityFingerprint: "fp", configuration: "{}", bytes },
    } satisfies StoredWorkspaceRevision)
    await done
  }
  await writeRow("rev-0", "cp-0")

  let evaluations = 0
  evalSpy.mockImplementation(async () => {
    evaluations += 1
    // Simulate another writer committing a newer revision while WASM ran.
    await writeRow(`rev-concurrent-${evaluations}`, `cp-concurrent-${evaluations}`)
    if (evaluations > 20) throw new Error("Unbounded CAS loop detected")
    return JSON.stringify({ checkpoint: `cp-next-${evaluations}`, state: null, effects: [] })
  })

  const { openBrowserWorkspaceEngine } = await import("./browserWorkspaceEngine")
  const runtime = await openBrowserWorkspaceEngine({
    workspace,
    profile,
    genesisOwner: profile.identity.personId,
    assertActive: () => {},
    notify: () => {},
    connect: async () => { throw new Error("unused") },
    handshake: () => undefined,
  })
  expect(runtime).toBeDefined()

  await expect(runtime!.dispatch({ type: "tickMirror", send: false })).rejects.toBeInstanceOf(ReplicaProgressConflictError)
  expect(evaluations).toBeLessThanOrEqual(8)
})
