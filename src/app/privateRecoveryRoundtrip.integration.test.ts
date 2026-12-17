import type * as WorkspaceDocumentWorkerClientModule from "../runtime/workspaceDocumentWorkerClient"
import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import * as Automerge from "@automerge/automerge/slim"
import { beforeAll, expect, it, vi } from "vitest"
import { initializeAutomerge } from "../crdt"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../domain/identity"
import { hydrate, resetStateForTest, useTincanban } from "../state"
import { openWorkspaceJournal, readWorkspaceRevisionRecord, transactionDone } from "../storageJournal"
import { defaultStorage } from "../storage"
import { createPrivateRecoveryForSelectedWorkspace } from "./privateRecoveryCreation"
import { inspectPrivateWorkspaceRecovery, restorePrivateWorkspaceRecovery } from "./workspaceHistoryRecovery"
import type { WorkspaceRecoveryRequest } from "../recovery/workspaceRecoveryWorkerOperations"

vi.mock("../runtime/workspaceDocumentWorkerClient", async importOriginal => ({
  ...await importOriginal<typeof WorkspaceDocumentWorkerClientModule>(),
  async verifyWorkspaceRecoveryInWorker(request: WorkspaceRecoveryRequest) {
    return (await import("../recovery/workspaceRecoveryWorkerOperations")).inspectWorkspaceRecoveryFile(request)
  },
}))

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given an owner board with archived history, when creating and restoring its encrypted private backup, then preserve its original item and history", async () => {
  resetIdentityStorageForTest(); resetStateForTest(); await bootstrapIdentity("Private export owner"); await hydrate()
  const app = useTincanban()
  await app.createWorkspaceAsync("Private export board", "blank")
  const column = Object.values(app.getActiveDoc()!.entities).find(entity => entity.kind === "column")!
  const itemId = crypto.randomUUID(), workspaceId = app.activeWorkspace.id, profile = app.getCurrentProfile()!
  await app.executeCommandAsync({ kind: "createItem", id: itemId, parentId: column.id, title: "Archived original" })
  const { compactWorkspaceHistory } = await import("../runtime/workspaceHistoryCompaction")
  await compactWorkspaceHistory({ workspaceId, profile, transitionId: crypto.randomUUID(), ensureCurrent: () => {} })
  const core = { tincanban: app }
  const backup = await createPrivateRecoveryForSelectedWorkspace(core as never)
  expect(backup.coverage).toBe("complete")
  const preview = await inspectPrivateWorkspaceRecovery(backup.file, backup.words)
  expect(preview).toMatchObject({ workspaceId, personId: profile.identity.personId, coverage: "complete" })
  const db = await openWorkspaceJournal(), tx = db.transaction(["snapshots", "revisions"], "readwrite"), done = transactionDone(tx)
  tx.objectStore("snapshots").delete(workspaceId); tx.objectStore("revisions").delete(workspaceId); await done
  await restorePrivateWorkspaceRecovery(core as never, preview, false)
  expect((await readWorkspaceRevisionRecord(workspaceId))?.recoveryPending).toBe(false)
  const restored = await defaultStorage.loadWorkspaceDoc(workspaceId)
  expect(restored?.doc.entities[itemId]?.title).toBe("Archived original")
  if (restored) Automerge.free(restored.doc)
  const history = await (await import("./workspaceArchivedEngine")).createArchivedWorkspaceHistory(app, workspaceId, itemId)
  expect((await history.loadNext()).entries.some(entry => entry.entityIds.includes(itemId))).toBe(true)
  history.dispose()
}, 60_000)
