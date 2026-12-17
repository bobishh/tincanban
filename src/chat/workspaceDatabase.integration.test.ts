import "fake-indexeddb/auto"
import { expect, it } from "vitest"
import { ChatStore, type StoredChatMessage } from "./store"

it("Given chat on two boards, when reopening its store, then retain messages separately in the workspace database", async () => {
  const first: StoredChatMessage = { id: crypto.randomUUID(), workspaceId: crypto.randomUUID(), personId: "person",
    createdAt: "2026-01-01T00:00:00.000Z", body: "First board", record: null }
  const second = { ...first, id: crypto.randomUUID(), workspaceId: crypto.randomUUID(), body: "Second board" }
  await new ChatStore().append(first)
  await new ChatStore().append(second)
  const reopened = new ChatStore()
  expect((await reopened.load(first.workspaceId)).messages).toEqual([first])
  expect((await reopened.load(second.workspaceId)).messages).toEqual([second])
  const names = (await indexedDB.databases()).map(database => database.name)
  expect(names).toContain("tincanban-workspace-state")
  expect(names).not.toContain("tincanban-chat-v1")
})
