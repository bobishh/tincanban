import { diff, getChangesSince, getHeads, hasHeads, stats, toJS, type Doc, type Patch } from "@automerge/automerge/slim"
import { validateWorkspaceDoc, type WorkspaceDocumentV2 } from "../domain/model"
import { projectWorkspaceView, type WorkspaceView } from "../stateProjection"
import type { WorkspaceEditorPatch, WorkspaceEditorSnapshot } from "../workspaceEditorDocument"

export type WorkspaceEditorUpdate = { revision: string | undefined; heads: string[];
  snapshot?: WorkspaceEditorSnapshot;
  delta?: { from: string[]; changes: Uint8Array[]; patch: WorkspaceEditorPatch; view: WorkspaceView; operationCount: number } }

export function createWorkspaceEditorUpdate(doc: Doc<WorkspaceDocumentV2>, revision: string | undefined,
  from: string[] | null): WorkspaceEditorUpdate {
  const heads = getHeads(doc).sort()
  if (!from || from.join() === heads.join()) return { revision, heads }
  if (!hasHeads(doc, from)) return { revision, heads, snapshot: createWorkspaceEditorSnapshot(doc, revision) }
  const changes = getChangesSince(doc, from)
  if (changes.length > 128 || changes.reduce((bytes, change) => bytes + change.byteLength, 0) > 256 * 1024) {
    return { revision, heads, snapshot: createWorkspaceEditorSnapshot(doc, revision) }
  }
  const document = toJS(doc)
  const patch = createWorkspaceEditorPatch(document, diff(doc, from, heads))
  if (!patch) return { revision, heads, snapshot: createWorkspaceEditorSnapshot(doc, revision, document) }
  return { revision, heads, delta: { from, changes, patch, view: projectWorkspaceView(document), operationCount: stats(doc).numOps } }
}

export function createWorkspaceEditorSnapshot(doc: Doc<WorkspaceDocumentV2>, revision: string | undefined,
  document = toJS(doc)): WorkspaceEditorSnapshot {
  const valid = validateWorkspaceDoc(document).ok
  return { document, revision, heads: getHeads(doc).sort(), view: valid ? projectWorkspaceView(document) : undefined,
    valid, operationCount: stats(doc).numOps }
}

function createWorkspaceEditorPatch(document: WorkspaceDocumentV2, patches: Patch[]): WorkspaceEditorPatch | undefined {
  const root = new Set<keyof Omit<WorkspaceDocumentV2, "entities">>(), entities = new Set<string>()
  for (const { path: [property, entityId] } of patches) {
    if (typeof property !== "string") return
    if (property === "entities") {
      if (typeof entityId !== "string") return
      entities.add(entityId)
    } else root.add(property as keyof Omit<WorkspaceDocumentV2, "entities">)
  }
  return { root: [...root].map(key => [key, Object.hasOwn(document, key) ? document[key] : undefined]),
    entities: [...entities].map(id => [id, Object.hasOwn(document.entities, id) ? document.entities[id] : undefined]) }
}
