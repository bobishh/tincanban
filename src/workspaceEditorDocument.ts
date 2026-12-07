import { getHeads, stats, type Doc } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2, WorkspaceEntity } from "./domain/model"
import type { WorkspaceView } from "./stateProjection"

export type WorkspaceEditorSnapshot = { document: WorkspaceDocumentV2; heads: string[]; view?: WorkspaceView;
  revision: string | undefined; valid: boolean; operationCount: number }
export type WorkspaceEditorPatch = {
  root: Array<[keyof Omit<WorkspaceDocumentV2, "entities">, unknown]>
  entities: Array<[string, WorkspaceEntity | undefined]>
}

const coordinates = new WeakMap<Doc<WorkspaceDocumentV2>, { heads: string[]; operationCount: number }>()

export function trackEditorDocument(document: WorkspaceDocumentV2, heads: string[], operationCount: number): Doc<WorkspaceDocumentV2> {
  coordinates.set(document, { heads, operationCount })
  return document
}

export function workspaceEditorHeads(doc: Doc<WorkspaceDocumentV2>): string[] {
  const known = coordinates.get(doc)
  return known ? [...known.heads] : getHeads(doc)
}

export function workspaceEditorOperationCount(doc: Doc<WorkspaceDocumentV2>): number {
  return coordinates.get(doc)?.operationCount ?? stats(doc).numOps
}
