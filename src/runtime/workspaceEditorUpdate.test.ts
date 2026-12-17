import "@automerge/automerge"
import * as Automerge from "@automerge/automerge/slim"
import { expect, it, vi } from "vitest"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { createWorkspaceEditorSnapshot } from "./workspaceEditorUpdate"

vi.mock("@automerge/automerge/slim", async importOriginal => {
  const actual = await importOriginal<typeof Automerge>()
  return { ...actual, getChangesMetaSince: vi.fn(actual.getChangesMetaSince) }
})

it("Given a large editor projection, when reread and then edited, reuse the history summary and inspect only the new changes", () => {
  const inspect = vi.mocked(Automerge.getChangesMetaSince)
  inspect.mockClear()
  const initial = Automerge.from({ id: "history-pressure", text: "a".repeat(251_000) })
  const reopened = Automerge.load<typeof initial>(Automerge.save(initial))
  const edited = Automerge.change(Automerge.clone(initial), draft => { draft.text += "b".repeat(251_000) })
  const project = (doc: typeof initial) => createWorkspaceEditorSnapshot(doc as unknown as Automerge.Doc<WorkspaceDocumentV2>, "saved")
  try {
    const first = project(initial)
    expect(first.historyPressure?.ordinary).toBe(false)
    expect(project(reopened).historyPressure).toEqual(first.historyPressure)
    expect(inspect.mock.calls.map(([, heads]) => heads)).toEqual([[]])

    expect(project(edited).historyPressure?.ordinary).toBe(true)
    expect(inspect.mock.calls.map(([, heads]) => heads)).toEqual([[], first.heads])
  } finally {
    Automerge.free(initial)
    Automerge.free(reopened)
    Automerge.free(edited)
  }
})

it("sends one patch for an admitted edit, rejects a stale base and falls back to a snapshot for unknown history", async () => {
  const { createWorkspaceDoc } = await import("../test/boardFixture")
  const { applyEditorUpdate } = await import("../stateEditorUpdate")
  const { createWorkspaceEditorUpdate } = await import("./workspaceEditorUpdate")
  const { trackEditorDocument } = await import("../workspaceEditorDocument")
  const original = createWorkspaceDoc("one-patch", "Previous", "owner", "job-search")
  const column = Object.values(original.entities).find(entity => entity.kind === "column")!
  original.entities.example = { id: "example", title: "First", body: "", values: {}, placement: { parentId: column.id, rank: "0/1" },
    createdAt: column.createdAt, updatedAt: column.createdAt }
  const base = Automerge.from({ ...original })
  const heads = Automerge.getHeads(base)
  const active = trackEditorDocument(Automerge.toJS(base), heads)
  const previous = createWorkspaceEditorSnapshot(base, "r1").view!
  const next = Automerge.change(Automerge.clone(base), d => { d.title = "Renamed"; d.entities.example!.title = "Second" })
  try {
    const update = structuredClone(createWorkspaceEditorUpdate(next, "r2", heads))
    expect(update.delta?.patch.root).toContainEqual(["title", "Renamed"])
    expect(update.delta).not.toHaveProperty("changes")
    expect(update.delta).not.toHaveProperty("view")
    const result = applyEditorUpdate(active, update, previous)!
    expect(result.view?.meta.title).toBe("Renamed")
    expect(result.view?.workspace.items.find(item => item.id === "example")?.title).toBe("Second")
    expect(result.view?.workspace.documents).toBe(previous.workspace.documents)
    expect(result.view).toEqual(createWorkspaceEditorSnapshot(next, "r2").view)
    expect(applyEditorUpdate(result.doc, update, previous)).toBeUndefined()
    const fallback = createWorkspaceEditorUpdate(next, "r2", ["0".repeat(64)])
    expect(fallback.snapshot?.document.title).toBe("Renamed")
  } finally { Automerge.free(base); Automerge.free(next) }
})
