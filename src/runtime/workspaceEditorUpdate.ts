import { diff, getChangesMetaSince, getChangesSince, getHeads, hasHeads, stats, toJS, type Doc, type Patch } from "@automerge/automerge/slim"
import { projectItemPriority } from "../domain/priority"
import { hasEntityKind, isItem, validateWorkspaceDoc, type Item, type WorkspaceDocumentV2 } from "../domain/model"
import { projectWorkspaceView, type WorkspaceView } from "../stateProjection"
import type { HistoryPressure, WorkspaceEditorPatch, WorkspaceEditorSnapshot } from "../workspaceEditorDocument"

export type WorkspaceEditorUpdate = { revision: string | undefined; heads: string[];
  snapshot?: WorkspaceEditorSnapshot;
  delta?: { from: string[]; patch: WorkspaceEditorPatch; historyPressure?: HistoryPressure } & ({ items: Item[] } | { view: WorkspaceView }) }

const archiveRequired = new WeakSet<Doc<WorkspaceDocumentV2>>()
export function markArchiveRequired(doc: Doc<WorkspaceDocumentV2>) { archiveRequired.add(doc) }

const activeHistoryOperationLimit = 250_000
type HistoryExtent = { workspaceId: string; heads: string[]; largestChange: number; compactRoot: number | null | undefined }
const emptyHistoryExtent: HistoryExtent = { workspaceId: "", heads: [], largestChange: 0, compactRoot: undefined }
let historyExtent = emptyHistoryExtent

function readHistoryPressure(doc: Doc<WorkspaceDocumentV2>, heads: string[], operations: number): HistoryPressure | undefined {
  if (archiveRequired.has(doc)) return { ordinary: true, compacted: true }
  if (operations < activeHistoryOperationLimit) return
  const { largestChange, compactRoot } = summarizeHistoryExtent(doc, heads)
  return { ordinary: operations - largestChange >= activeHistoryOperationLimit,
    compacted: typeof compactRoot === "number" && operations - compactRoot >= activeHistoryOperationLimit }
}

function summarizeHistoryExtent(doc: Doc<WorkspaceDocumentV2>, heads: string[]) {
  const prior = historyExtent.workspaceId === doc.id ? historyExtent : emptyHistoryExtent
  if (prior.heads.join() === heads.join()) return prior
  const ancestor = hasHeads(doc, prior.heads) ? prior : emptyHistoryExtent
  let { largestChange, compactRoot } = ancestor
  for (const change of getChangesMetaSince(doc, ancestor.heads)) {
    const count = change.maxOp - change.startOp + 1
    largestChange = Math.max(largestChange, count)
    if (!change.deps.length) {
      compactRoot = compactRoot === undefined && change.message?.includes('"kind":"workspace-history-basis"') ? count : null
    }
  }
  historyExtent = { workspaceId: doc.id, heads: [...heads], largestChange, compactRoot }
  return historyExtent
}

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
  const edits = diff(doc, from, heads)
  const patch = createWorkspaceEditorPatch(document, edits)
  if (!patch) return { revision, heads, snapshot: createWorkspaceEditorSnapshot(doc, revision, document) }
  return { revision, heads, delta: { from, patch, ...projectEdits(document, edits, patch),
    historyPressure: readHistoryPressure(doc, heads, stats(doc).numOps) } }
}

// These fields cannot change membership, ordering, archive visibility or the board schema.
function projectEdits(document: WorkspaceDocumentV2, edits: Patch[], patch: WorkspaceEditorPatch) {
  const local = edits.every(({ path: [root, , field] }) => root === "title" ||
    root === "entities" && typeof field === "string" && ["title", "body", "values", "updatedAt", "lastActivityAt"].includes(field))
  if (!local) return { view: projectWorkspaceView(document) }
  const board = Object.values(document.entities).find(entity => hasEntityKind(entity, "board"))
  const items: Item[] = []
  for (const [, item] of patch.entities) {
    if (!isItem(item)) return { view: projectWorkspaceView(document) }
    items.push(projectItemPriority(board, item, board?.cardPresentation?.narrativeFieldId))
  }
  return { items }
}

export function createWorkspaceEditorSnapshot(doc: Doc<WorkspaceDocumentV2>, revision: string | undefined,
  document = toJS(doc)): WorkspaceEditorSnapshot {
  const valid = validateWorkspaceDoc(document).ok
  const heads = getHeads(doc).sort(), operationCount = stats(doc).numOps
  return { document, revision, heads, operationCount, view: valid ? projectWorkspaceView(document) : undefined,
    valid, historyPressure: readHistoryPressure(doc, heads, operationCount) }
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
