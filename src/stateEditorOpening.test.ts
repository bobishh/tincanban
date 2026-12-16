import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createWorkspaceDoc } from "./domain/seeds"
import { openWorkspaceJournal, transactionDone, type StoredWorkspaceRevision, type StoredWorkspaceSnapshot } from "./storageJournal"
import { WorkspaceStorage, WorkspaceRevisionConflict } from "./storage"

const mocks = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
}))

vi.mock("./sync/workspaceDocumentWorkerClient", () => ({
  readWorkspaceEditorSnapshotInWorker: mocks.readSnapshot,
}))

async function putRevisionAndSnapshot(row: StoredWorkspaceRevision, snapshot: StoredWorkspaceSnapshot) {
  const db = await openWorkspaceJournal()
  const tx = db.transaction(["revisions", "snapshots"], "readwrite")
  const done = transactionDone(tx)
  tx.objectStore("revisions").put(row)
  tx.objectStore("snapshots").put(snapshot)
  await done
}

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn() })
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  mocks.readSnapshot.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it("Given a transport-only Rusty poll advances revision without changing admitted heads, When opening the board editor, Then accept the snapshot on the first read without conflict", async () => {
  const workspaceId = "board-transport-bump"
  const doc = createWorkspaceDoc(workspaceId, "Stable board", "owner-1", "blank")
  const heads = ["head-a"]
  const engine = { authorityFingerprint: "fp", configuration: "{}", bytes: "checkpoint-1" }
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "rev-1", editorRevision: "rev-1", workspaceEngine: engine },
    { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
      heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
  )

  mocks.readSnapshot.mockImplementation(async () => {
    await putRevisionAndSnapshot(
      { id: workspaceId, workspaceId, revision: "rev-2", editorRevision: "rev-2", workspaceEngine: { ...engine, bytes: "checkpoint-2" } },
      { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
        heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
    )
    return { document: doc, revision: "rev-1", heads, view: undefined, valid: true, operationCount: 1 }
  })

  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  const opened = await openWorkspaceEditor(workspaceId, new WorkspaceStorage())
  expect(opened?.doc.id).toBe(workspaceId)
  expect(mocks.readSnapshot).toHaveBeenCalledTimes(1)
})

it("Given an authority refresh clears editorRevision during open, When opening the board editor, Then reject stale snapshots and retry", async () => {
  const workspaceId = "board-authority-bump"
  const doc = createWorkspaceDoc(workspaceId, "Refreshing board", "owner-1", "blank")
  const heads = ["head-a"]
  const engine = { authorityFingerprint: "fp", configuration: "{}", bytes: "checkpoint-1" }
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "rev-1", editorRevision: "rev-1", workspaceEngine: engine },
    { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
      heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
  )

  mocks.readSnapshot.mockImplementation(async () => {
    await putRevisionAndSnapshot(
      { id: workspaceId, workspaceId, revision: "rev-authority", editorRevision: "rev-1", workspaceEngine: { ...engine, bytes: "checkpoint-2" } },
      { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
        heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
    )
    return { document: doc, revision: "rev-1", heads, view: undefined, valid: true, operationCount: 1 }
  })

  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  await expect(openWorkspaceEditor(workspaceId, new WorkspaceStorage())).rejects.toBeInstanceOf(WorkspaceRevisionConflict)
  expect(mocks.readSnapshot).toHaveBeenCalledTimes(3)
})
