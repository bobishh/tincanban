import { isAutomerge, toJS, type Doc } from "@automerge/automerge/slim"
import type { WorkspaceView } from "./stateProjection"
import type { WorkspaceDocumentV2 } from "./domain/model"
import type { WorkspaceEditorUpdate } from "./runtime/workspaceEditorUpdate"
import { trackEditorDocument, workspaceEditorHeads, type HistoryPressure, type WorkspaceEditorPatch } from "./workspaceEditorDocument"

export function applyEditorUpdate(active: Doc<WorkspaceDocumentV2> | undefined, update: WorkspaceEditorUpdate, previous: WorkspaceView) {
  const { snapshot, delta, heads } = update
  if (snapshot) {
    if (!snapshot.valid || active && snapshot.document.id !== active.id) throw new Error("Saved board projection is invalid")
    return { doc: trackEditorDocument(snapshot.document, heads, snapshot.historyPressure), view: snapshot.view }
  }
  if (!active || !delta || workspaceEditorHeads(active).sort().join() !== delta.from.join()) return
  const doc = applyWorkspaceEditorPatch(isAutomerge(active) ? toJS(active) : active, heads, delta.historyPressure, delta.patch)
  if ("view" in delta) return { doc, view: delta.view }
  const changed = new Map(delta.items.map(item => [item.id, item]))
  const items = previous.workspace.items.map(item => changed.get(item.id) ?? item)
  return { doc, view: { meta: { ...previous.meta, title: doc.title }, workspace: { ...previous.workspace, items } } }
}

function applyWorkspaceEditorPatch(doc: Doc<WorkspaceDocumentV2>, heads: string[], historyPressure: HistoryPressure | undefined,
  patch: WorkspaceEditorPatch): Doc<WorkspaceDocumentV2> {
  const next = { ...doc }
  if (patch.entities.length) {
    next.entities = { ...doc.entities }
    for (const [id, entity] of patch.entities) {
      if (entity === undefined) delete next.entities[id]
      else Object.defineProperty(next.entities, id, { value: entity, enumerable: true, writable: true, configurable: true })
    }
  }
  for (const [key, value] of patch.root) {
    if (value === undefined) Reflect.deleteProperty(next, key)
    else Object.defineProperty(next, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return trackEditorDocument(next, heads, historyPressure)
}
