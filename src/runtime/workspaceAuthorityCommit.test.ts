import { beforeEach, expect, it, vi } from "vitest"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { openWorkspaceJournal, readWorkspaceRevisionRecord, requestResult, transactionDone } from "../storageJournal"
import { commitWorkspaceAuthority, completeWorkspaceAuthorityProjection, persistRuntimeCheckpoint } from "./workspaceCommit"

beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange) })

it("Given an authority change, when interrupted after checkpoint CAS, then remain fenced and finish the same intent once", async () => {
  const database = await openWorkspaceJournal(), tx = database.transaction(["revisions", "snapshots"], "readwrite"), done = transactionDone(tx)
  const checkpoint = { bytes: "old", configuration: "{}", authorityFingerprint: "old" }
  tx.objectStore("revisions").put({ id: "board", workspaceId: "board", revision: "old", workspaceEngine: checkpoint })
  tx.objectStore("snapshots").put({ id: "board", workspaceId: "board", ownerPersonId: "owner", title: "Board", heads: ["a"], bytes: new Uint8Array([1]) })
  await done
  const intent = { id: "intent", personId: "guest", previous: { version: 1 }, projected: { version: 2 } }
  const next = { ...checkpoint, bytes: "new", authorityFingerprint: "new" }
  const projection = { state: { id: "board", title: "Board", ownerPersonId: "owner" }, heads: ["b"], bytes: new Uint8Array([2]) }
  await expect(commitWorkspaceAuthority(database, "board", "old", intent, next, projection, () => {}, () => { throw new Error("write failed") })).rejects.toThrow("write failed")
  expect((await readWorkspaceRevisionRecord("board"))?.revision).toBe("old")
  const committed = await commitWorkspaceAuthority(database, "board", "old", intent, next, projection, () => {}, () => {})
  expect(committed.updated?.recoveryPending).toBe(true)
  await expect(persistRuntimeCheckpoint(database, "board", committed.updated!.revision,
    { kind: "advance", bytes: "other", checkWrite() {} }, () => {})).rejects.toThrow(/pending/i)
  await expect(persistRuntimeCheckpoint(database, "board", committed.updated!.revision,
    { kind: "recover", recoveryId: "different", checkpoint: next, projection }, () => {})).rejects.toThrow(/pending/i)
  const retry = await commitWorkspaceAuthority(database, "board", "old", intent, next, projection, () => {}, () => {})
  expect(retry.updated?.revision).toBe(committed.updated?.revision)
  await expect(commitWorkspaceAuthority(database, "board", "old", { ...intent, personId: "other" }, next, projection, () => {}, () => {})).rejects.toThrow()
  await expect(completeWorkspaceAuthorityProjection(database, "board", committed.updated!.revision, "other", "new", () => {})).rejects.toThrow()
  await completeWorkspaceAuthorityProjection(database, "board", committed.updated!.revision, "intent", "new", () => {})
  expect((await readWorkspaceRevisionRecord("board"))?.recoveryPending).toBe(false)
})

it("Given a retired member authority CAS, when projection completes and retries, then retain evidence without reopening access", async () => {
  const database = await openWorkspaceJournal(), tx = database.transaction(["revisions", "snapshots"], "readwrite"), done = transactionDone(tx)
  const checkpoint = { bytes: "old", configuration: "{}", authorityFingerprint: "old" }
  tx.objectStore("revisions").put({ id: "board", workspaceId: "board", revision: "old", workspaceEngine: checkpoint })
  tx.objectStore("snapshots").put({ id: "board", workspaceId: "board", ownerPersonId: "owner", title: "Board", heads: ["a"], bytes: new Uint8Array([1]) })
  await done
  const intent = { id: "retire", personId: "guest", previous: { version: 1 }, projected: { version: 2 }, access: "retired" as const }
  const next = { ...checkpoint, bytes: "new", authorityFingerprint: "new" }
  const projection = { state: { id: "board", title: "Board", ownerPersonId: "owner" }, heads: ["b"], bytes: new Uint8Array([2]) }
  const committed = await commitWorkspaceAuthority(database, "board", "old", intent, next, projection, () => {}, () => {})
  const revision = committed.updated!.revision
  await expect(completeWorkspaceAuthorityProjection(database, "board", revision, "other", "new", () => {})).rejects.toThrow()
  await completeWorkspaceAuthorityProjection(database, "board", revision, "retire", "new", () => {})
  await completeWorkspaceAuthorityProjection(database, "board", revision, "retire", "new", () => {})
  const retained = await readWorkspaceRevisionRecord("board")
  expect(retained?.recoveryPending).toBe(false)
  expect(retained?.workspaceEngine?.bytes).toBe("new")
  expect(retained?.projectionOwner).toBeUndefined()
  expect(retained?.editorHeads).toBeUndefined()
  expect(retained?.admissionKey).toBeUndefined()
  const read = database.transaction("snapshots")
  const snapshot = await requestResult(read.objectStore("snapshots").get("board")) as { bytes: Uint8Array }
  expect(snapshot.bytes).toEqual(new Uint8Array([2]))
})
