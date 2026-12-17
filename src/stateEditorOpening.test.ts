import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createWorkspaceDoc } from "./domain/seeds"
import { openWorkspaceJournal, transactionDone, type StoredWorkspaceRevision, type StoredWorkspaceSnapshot } from "./storageJournal"
import { WorkspaceStorage, WorkspaceRevisionConflict } from "./storage"
import { stateRuntime } from "./stateContext"

const mocks = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
}))

vi.mock("./runtime/workspaceDocumentWorkerClient", () => ({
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
  stateRuntime.currentProfile = { identity: { personId: "owner-1" } } as never
})

afterEach(() => {
  stateRuntime.currentProfile = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("Given a transport-only Rusty poll advances revision without changing admitted heads, When opening the board editor, Then accept the snapshot on the first read without conflict", async () => {
  const workspaceId = "board-transport-bump"
  const doc = createWorkspaceDoc(workspaceId, "Stable board", "owner-1", "blank")
  const heads = ["head-a"]
  const engine = { authorityFingerprint: "fp", configuration: "{}", bytes: "checkpoint-1" }
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "rev-1", editorHeads: heads, workspaceEngine: engine },
    { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
      heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
  )

  mocks.readSnapshot.mockImplementation(async () => {
    await putRevisionAndSnapshot(
      { id: workspaceId, workspaceId, revision: "rev-2", editorHeads: heads, workspaceEngine: { ...engine, bytes: "checkpoint-2" } },
      { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
        heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
    )
    return { document: doc, revision: "rev-1", heads, view: undefined, valid: true }
  })

  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  const reads = vi.spyOn(IDBObjectStore.prototype, "get")
  const opened = await openWorkspaceEditor(workspaceId, new WorkspaceStorage())
  expect(opened?.doc.id).toBe(workspaceId)
  expect(mocks.readSnapshot).toHaveBeenCalledTimes(1)
  expect(reads.mock.contexts.map(store => (store as IDBObjectStore).name)).not.toContain("revisions")
})

it("Given an authority refresh invalidates the admitted editor heads during open, When opening the board editor, Then reject stale snapshots and retry", async () => {
  const workspaceId = "board-authority-bump"
  const doc = createWorkspaceDoc(workspaceId, "Refreshing board", "owner-1", "blank")
  const heads = ["head-a"]
  const engine = { authorityFingerprint: "fp", configuration: "{}", bytes: "checkpoint-1" }
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "rev-1", editorHeads: heads, workspaceEngine: engine },
    { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
      heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
  )

  mocks.readSnapshot.mockImplementation(async () => {
    await putRevisionAndSnapshot(
      { id: workspaceId, workspaceId, revision: "rev-authority", workspaceEngine: { ...engine, bytes: "checkpoint-2" } },
      { id: workspaceId, workspaceId, title: doc.title, archivedAt: null, ownerPersonId: doc.ownerPersonId,
        heads, bytes: new Uint8Array([1, 2]), savedAt: new Date().toISOString() },
    )
    return { document: doc, revision: "rev-1", heads, view: undefined, valid: true }
  })

  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  await expect(openWorkspaceEditor(workspaceId, new WorkspaceStorage())).rejects.toBeInstanceOf(WorkspaceRevisionConflict)
  expect(mocks.readSnapshot).toHaveBeenCalledTimes(3)
})

it("Given an authority change invalidated the admitted projection, when opening its checkpoint, then reject the stale projection", async () => {
  vi.stubGlobal("window", undefined)
  const workspaceId = "board-authority-pending"
  const doc = createWorkspaceDoc(workspaceId, "Pending", "owner-1", "blank")
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "rev-2", workspaceEngine: { authorityFingerprint: "old", configuration: "{}", bytes: "old" } },
    { id: workspaceId, workspaceId, title: doc.title, ownerPersonId: doc.ownerPersonId, heads: ["old"], bytes: new Uint8Array([1]), savedAt: new Date().toISOString() },
  )
  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  await expect(openWorkspaceEditor(workspaceId, new WorkspaceStorage())).rejects.toThrow("Workspace access is pending")
})

it("Given recovery staged a checkpoint without editor heads, when opening, then keep the previous snapshot hidden until activation", async () => {
  const workspaceId = "pending-recovery"
  await putRevisionAndSnapshot(
    { id: workspaceId, workspaceId, revision: "pending", recoveryPending: true, recoveryId: "restore",
      workspaceEngine: { authorityFingerprint: "fp", configuration: "{}", bytes: "checkpoint" } },
    { id: workspaceId, workspaceId, title: "Hidden", heads: ["old"], bytes: new Uint8Array([1]), savedAt: new Date().toISOString() },
  )
  const { openWorkspaceEditor } = await import("./stateEditorOpening")
  await expect(openWorkspaceEditor(workspaceId, new WorkspaceStorage())).rejects.toThrow("Workspace recovery is pending")
  expect(mocks.readSnapshot).not.toHaveBeenCalled()
})
