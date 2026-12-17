import { IDBFactory } from "fake-indexeddb"
import { afterEach, expect, it, vi } from "vitest"
import { createWorkspaceHistoryPreparation } from "./historyPreparationRepository"

afterEach(() => vi.unstubAllGlobals())

it("Given a failed archive upload, reopening its preparation reuses private recovery storage without opening the old journal", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  const digest = "A".repeat(43)
  const identity = { transitionId: crypto.randomUUID(), personId: digest, workspaceId: "board", historyEpoch: 1,
    previousBaselineId: null, sourceRevision: digest, authorityRevision: digest, privateBinding: digest,
    storage: { origin: "https://mirror.example", scopeId: "board", policyRevision: 1, servicePublicKey: digest, keyEpoch: 1, keyDigest: digest } }
  const open = () => createWorkspaceHistoryPreparation(identity, () => {})
  const captured = await open().capture([new Uint8Array([1, 2, 3])])
  expect(await open().read()).toEqual(captured)
  expect((await indexedDB.databases()).map(db => db.name)).toEqual(["tincanban-private-workspace-recovery-v1"])
})
