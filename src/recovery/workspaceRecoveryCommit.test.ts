import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, expect, it, vi } from "vitest"
import { openWorkspaceJournal, requestResult, transactionDone } from "../storageJournal"
import { persistRuntimeCheckpoint } from "../runtime/workspaceCommit"

afterEach(() => vi.unstubAllGlobals())
it("Given a recovered checkpoint, when a reply is lost and the same recovery retries, then publish once without replacing a newer revision", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  const database = await openWorkspaceJournal()
  const update = { kind: "recover" as const, recoveryId: "recovery-one", checkpoint: { bytes: "checkpoint", configuration: JSON.stringify({ localPerson: "owner", localDevice: "device", localAccessEpoch: 1 }), authorityFingerprint: "authority" },
    projection: { bytes: new Uint8Array([1]), heads: ["head"], state: { id: "board", title: "Recovered", ownerPersonId: "owner", archivedAt: null } } }
  const first = await persistRuntimeCheckpoint(database, "board", null, update, () => {})
  expect(first.matched).toBe(true)
  const retry = await persistRuntimeCheckpoint(database, "board", null, update, () => {})
  expect(retry.matched).toBe(true)
  const tx = database.transaction(["revisions", "snapshots"]), done = transactionDone(tx)
  const revision = await requestResult(tx.objectStore("revisions").get("board"))
  const snapshot = await requestResult(tx.objectStore("snapshots").get("board"))
  await done
  expect(revision.revision).toBe(first.updated?.revision)
  expect(revision.recoveryId).toBe("recovery-one")
  expect(snapshot.bytes).toEqual(new Uint8Array([1]))
  expect((await persistRuntimeCheckpoint(database, "board", null, { ...update, recoveryId: "other" }, () => {})).matched).toBe(false)
  await expect(persistRuntimeCheckpoint(database, "board", null, { ...update, checkpoint: { ...update.checkpoint, bytes: "different" } }, () => {})).rejects.toThrow(/changed/i)
})
