import { getHeads, type Doc } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2, WorkspaceEntity } from "./domain/model"
import type { WorkspaceView } from "./stateProjection"

export type HistoryPressure = { ordinary: boolean; compacted: boolean }
export type WorkspaceEditorSnapshot = { document: WorkspaceDocumentV2; heads: string[]; view?: WorkspaceView;
  revision: string | undefined; valid: boolean; operationCount: number; historyPressure?: HistoryPressure }
export type WorkspaceEditorPatch = {
  root: Array<[keyof Omit<WorkspaceDocumentV2, "entities">, unknown]>
  entities: Array<[string, WorkspaceEntity | undefined]>
}

const coordinates = new WeakMap<Doc<WorkspaceDocumentV2>, { heads: string[]; pressure?: HistoryPressure }>()

export function trackEditorDocument(document: WorkspaceDocumentV2, heads: string[], pressure?: HistoryPressure): Doc<WorkspaceDocumentV2> {
  coordinates.set(document, { heads, pressure })
  return document
}

export function workspaceEditorHeads(doc: Doc<WorkspaceDocumentV2>): string[] {
  const known = coordinates.get(doc)
  return known ? [...known.heads] : getHeads(doc)
}

export function workspaceEditorHistoryPressure(doc: Doc<WorkspaceDocumentV2>): HistoryPressure | undefined {
  return coordinates.get(doc)?.pressure
}
