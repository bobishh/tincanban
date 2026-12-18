import { getChildren } from "./ancestry"
import { isArchiveColumn } from "./archiveColumn"
import type { Board, Column, WorkspaceDocumentV2 } from "./model"

/** Tasks carry no field values. Creation must not require or derive values from their title. */
export function taskInboxes(doc: WorkspaceDocumentV2, board: Board): Column[] {
  if (doc.archivedAt || board.archivedAt || board.publicationOrigin !== undefined) throw new Error("Select an active private board")
  const children = getChildren(doc.entities, board.id).filter(entity => !entity.archivedAt)
  if (board.cardPresentation?.titleFieldIds?.length || children.some(entity => entity.kind === "field" && entity.required)) {
    throw new Error("Select a board without required fields or titles derived from fields")
  }
  const inboxes = children.filter((entity): entity is Column => entity.kind === "column" && !isArchiveColumn(entity, board))
  if (!inboxes.length) throw new Error("This board needs an active inbox column outside Archive")
  return inboxes
}
