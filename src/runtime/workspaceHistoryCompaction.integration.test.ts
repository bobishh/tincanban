import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import * as Automerge from "@automerge/automerge/slim"
import { beforeAll, expect, it, vi } from "vitest"
import { initializeAutomerge } from "../crdt"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../domain/identity"
import { hydrate, resetStateForTest, useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { readWorkspaceRevisionRecord } from "../storageJournal"
import { compactWorkspaceHistory } from "./workspaceHistoryCompaction"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given an admitted owner board, when locally compacting and retrying the same transition, then preserve its item and original history once", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  await bootstrapIdentity("Archive owner"); await hydrate()
  const app = useTincanban()
  await app.createWorkspaceAsync("Archive board", "blank")
  const doc = app.getActiveDoc()!, column = Object.values(doc.entities).find(entity => entity.kind === "column")
  if (!column) throw new Error("Fixture has no column")
  const itemId = crypto.randomUUID()
  await app.executeCommandAsync({ kind: "createItem", id: itemId, parentId: column.id, title: "Original item" })
  const workspaceId = app.activeWorkspace.id, profile = app.getCurrentProfile()!, transitionId = crypto.randomUUID()
  const originals = await import("../recovery/workspacePeerHistoryRecoveryObjects")
  const retain = originals.retainLocalPeerHistoryArchive
  let retainedBaseline = "", retainedObject = ""
  const interrupted = vi.spyOn(originals, "retainLocalPeerHistoryArchive").mockImplementationOnce(async (...args) => {
    await retain(...args)
    retainedBaseline = args[2]; retainedObject = args[3].keys().next().value!
    throw new Error("Interrupted after retaining originals")
  })
  const before = await readWorkspaceRevisionRecord(workspaceId)
  await expect(compactWorkspaceHistory({ workspaceId, profile, transitionId, ensureCurrent: () => {} }))
    .rejects.toThrow("Interrupted after retaining originals")
  expect((await readWorkspaceRevisionRecord(workspaceId))?.revision).toBe(before?.revision)
  expect(await originals.readPeerHistoryRecoveryObject(profile.identity.personId, workspaceId, retainedBaseline, retainedObject, () => {})).toBeDefined()
  interrupted.mockRestore()
  const first = await compactWorkspaceHistory({ workspaceId, profile, transitionId, ensureCurrent: () => {} })
  expect(first.baselineId).toBe(retainedBaseline)
  const saved = await readWorkspaceRevisionRecord(workspaceId)
  expect(saved?.workspaceEngine).toBeDefined()
  expect(first.baselineId).toBeTruthy()
  const second = await compactWorkspaceHistory({ workspaceId, profile, transitionId, ensureCurrent: () => {} })
  expect(second.baselineId).toBe(first.baselineId)
  expect((await readWorkspaceRevisionRecord(workspaceId))?.revision).toBe(saved?.revision)
  const reopened = await defaultStorage.loadWorkspaceDoc(workspaceId)
  expect(reopened?.doc.entities[itemId]?.title).toBe("Original item")
  if (reopened) Automerge.free(reopened.doc)
  const { createArchivedWorkspaceHistory } = await import("../app/workspaceArchivedEngine")
  const history = await createArchivedWorkspaceHistory(app, workspaceId, itemId)
  const page = await history.loadNext()
  const created = page.entries.find(entry => entry.entityIds.includes(itemId))
  expect(created).toBeDefined()
  expect((await history.readVersion(created!.hash)).item.title).toBe("Original item")
  history.dispose()
})

it("Given an admitted edit during archive preparation, when the checkpoint changes, then keep the new edit and reject the stale archive", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  await bootstrapIdentity("Concurrent archive owner"); await hydrate()
  const app = useTincanban()
  await app.createWorkspaceAsync("Concurrent archive board", "blank")
  const column = Object.values(app.getActiveDoc()!.entities).find(entity => entity.kind === "column")
  if (!column) throw new Error("Fixture has no column")
  const workspaceId = app.activeWorkspace.id, profile = app.getCurrentProfile()!, itemId = crypto.randomUUID()
  const originals = await import("../recovery/workspacePeerHistoryRecoveryObjects")
  const retain = originals.retainLocalPeerHistoryArchive
  const interleave = vi.spyOn(originals, "retainLocalPeerHistoryArchive").mockImplementationOnce(async (...args) => {
    await retain(...args)
    await app.executeCommandAsync({ kind: "createItem", id: itemId, parentId: column.id, title: "Concurrent item" })
  })
  try {
    await expect(compactWorkspaceHistory({ workspaceId, profile, transitionId: crypto.randomUUID(), ensureCurrent: () => {} })).rejects.toThrow()
    const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
    expect(saved?.doc.entities[itemId]?.title).toBe("Concurrent item")
    if (saved) Automerge.free(saved.doc)
  } finally { interleave.mockRestore() }
}, 120_000)

it.each(["cursor", "access", "review"])("Given a prepared archive, when %s advances before signing, then only transport progress can carry the proposal", async change => {
  resetIdentityStorageForTest(); resetStateForTest()
  await bootstrapIdentity("Archive owner"); await hydrate()
  const app = useTincanban()
  await app.createWorkspaceAsync("Archive in flight", "blank")
  const workspaceId = app.activeWorkspace.id, profile = app.getCurrentProfile()!
  const { openWorkspaceJournal, transactionDone } = await import("../storageJournal")
  const worker = await import("./workspaceArchiveWorkerClient")
  const prepare = worker.runHistoryArchiveInWorker
  const race = vi.spyOn(worker, "runHistoryArchiveInWorker").mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args)
    const row = (await readWorkspaceRevisionRecord(workspaceId))!
    const checkpoint = row.workspaceEngine!
    const tx = (await openWorkspaceJournal()).transaction("revisions", "readwrite")
    const done = transactionDone(tx)
    tx.objectStore("revisions").put({ ...row, revision: "advanced", workspaceEngine: { ...checkpoint,
      authorityFingerprint: change === "access" ? "revoked" : checkpoint.authorityFingerprint,
      reviewPending: change === "review" ? true : checkpoint.reviewPending } })
    await done
    return prepared
  })
  try {
    const result = compactWorkspaceHistory({ workspaceId, profile, transitionId: crypto.randomUUID(), ensureCurrent() {} })
    if (change === "cursor") await expect(result).resolves.toHaveProperty("baselineId")
    else await expect(result).rejects.toThrow(/changed/i)
    expect(race).toHaveBeenCalledOnce()
  } finally { race.mockRestore() }
}, 120_000)
