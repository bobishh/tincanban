import * as Automerge from "@automerge/automerge/slim"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { initializeAutomerge } from "../crdt"
import { recoverWorkspaceReceipts } from "./workspaceHistoryRecoveryOriginals"
import { WORKSPACE_RECOVERY_STORES } from "../workspaceRecoveryStores"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"

beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})
function fixture() {
  const workspaceId = "originals-workspace"
  const document = Automerge.from({ id: workspaceId, title: "Original" })
  const changeBytes = Automerge.getAllChanges(document)[0]!, changeHash = Automerge.decodeChange(changeBytes).hash
  const receipt = { transactionId: "original-transaction", beforeHeads: [], afterHeads: [changeHash], changeHash, changedEntityIds: [], saved: true }
  const journal = {} as WorkspaceRecoveryJournal
  for (const store of WORKSPACE_RECOVERY_STORES) journal[store] = []
  journal.deltas.push({ id: "old-delta", value: { id: "old-delta", workspaceId, generation: "old-generation", savedAt: "original-time",
    command: { changeBytes, receipt } } })
  return { workspaceId, document, journal, receipt }
}

it("recovers a legacy delta receipt while leaving the source unchanged", () => {
  const { workspaceId, document, journal, receipt } = fixture()
  try {
    const source = structuredClone(journal)
    const recovered = recoverWorkspaceReceipts(journal, workspaceId)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.value).toMatchObject({ receipt })
    expect(journal).toEqual(source)
  } finally { Automerge.free(document) }
})

it("rejects a receipt bound to a different change or workspace", () => {
  const { workspaceId, document, journal, receipt } = fixture()
  try {
    expect(() => recoverWorkspaceReceipts(journal, "another-workspace")).toThrow(/binding/i)
    receipt.changeHash = "0".repeat(64)
    expect(() => recoverWorkspaceReceipts(journal, workspaceId)).toThrow(/hash/i)
  } finally { Automerge.free(document) }
})
