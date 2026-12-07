import { hasEntityKind, type WorkspaceDocumentV2 } from "../domain/model"

export type WorkspaceDocumentSummary = {
  id: string
  ownerPersonId: string
  boardId: string | null
  heads: string[]
  emptyDefault?: boolean
}

export function summarizeWorkspaceDocument(doc: WorkspaceDocumentV2, heads: string[]): WorkspaceDocumentSummary {
  const board = Object.values(doc.entities).find(entity => hasEntityKind(entity, "board"))
  return { id: doc.id, ownerPersonId: doc.ownerPersonId, boardId: board?.id ?? null, heads }
}
