import { applyChanges, clone, free, isAutomerge, type Doc } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import type { WorkspaceEditorUpdate } from "./sync/workspaceEditorUpdate"
import { trackEditorDocument, workspaceEditorHeads, type WorkspaceEditorPatch } from "./workspaceEditorDocument"

export function applyEditorUpdate(active: Doc<WorkspaceDocumentV2> | undefined, update: WorkspaceEditorUpdate) {
  const { snapshot, delta, heads } = update
  if (snapshot) {
    if (!snapshot.valid || active && snapshot.document.id !== active.id) throw new Error("Saved board projection is invalid")
    return { doc: trackEditorDocument(snapshot.document, heads, snapshot.operationCount), view: snapshot.view }
  }
  if (!active || !delta || workspaceEditorHeads(active).sort().join() !== delta.from.join()) return
  if (!isAutomerge(active)) return { doc: applyWorkspaceEditorPatch(active, heads, delta.operationCount, delta.patch), view: delta.view }
  const [doc] = applyChanges(clone(active), delta.changes)
  if (workspaceEditorHeads(doc).sort().join() === heads.join()) return { doc, view: delta.view }
  free(doc)
}

function applyWorkspaceEditorPatch(doc: Doc<WorkspaceDocumentV2>, heads: string[], operationCount: number,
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
  return trackEditorDocument(next, heads, operationCount)
}
