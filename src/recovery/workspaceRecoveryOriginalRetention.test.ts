import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { expect, it, vi } from "vitest"
import { retainWorkspaceRecoveryJournal, readStoredWorkspaceRecoveryCopy } from "./workspaceHistoryRecoveryJournal"
import { WORKSPACE_RECOVERY_STORES } from "../workspaceRecoveryStores"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"

it("Given original workspace records, when retention retries, then preserve exact bytes and reject a different retry", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  try {
    const journal = Object.fromEntries(WORKSPACE_RECOVERY_STORES.map(name => [name, []])) as unknown as WorkspaceRecoveryJournal
    journal.snapshots = [{ id: "board", value: { id: "board", workspaceId: "board", bytes: new Uint8Array([1, 2]) } }]
    const id = "d1c704c1-fb2b-45d2-9567-1ace4bce207c"
    await retainWorkspaceRecoveryJournal("owner", "board", id, "copy", journal, () => {})
    await retainWorkspaceRecoveryJournal("owner", "board", id, "copy", journal, () => {})
    expect((await readStoredWorkspaceRecoveryCopy("owner", "board", id))?.journal.snapshots).toEqual(journal.snapshots)
    const changed = structuredClone(journal); changed.snapshots[0]!.value = { id: "board", workspaceId: "board", bytes: new Uint8Array([9]) }
    await expect(retainWorkspaceRecoveryJournal("owner", "board", id, "copy", changed, () => {})).rejects.toThrow(/changed/i)
  } finally { vi.unstubAllGlobals() }
})

it("Given an existing workspace, when preparing replacement, then retain its original snapshot before any checkpoint write", async () => {
  const { openWorkspaceJournal, transactionDone } = await import("../storageJournal")
  const { retainCurrentWorkspaceRecovery } = await import("./workspaceHistoryRecoveryEvidence")
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  try {
    const database = await openWorkspaceJournal(), tx = database.transaction("snapshots", "readwrite"), done = transactionDone(tx)
    tx.objectStore("snapshots").put({ id: "board", workspaceId: "board", bytes: new Uint8Array([5, 6]), title: "Original", heads: [], savedAt: "2026-01-01T00:00:00Z" })
    await done
    const id = "d1c704c1-fb2b-45d2-9567-1ace4bce207c"
    await retainCurrentWorkspaceRecovery("owner", "board", id, () => {})
    expect((await readStoredWorkspaceRecoveryCopy("owner", "board", id))?.journal.snapshots[0]?.value).toMatchObject({ bytes: new Uint8Array([5, 6]) })
  } finally { vi.unstubAllGlobals() }
})
