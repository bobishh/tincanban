import { hasEntityKind, type WorkspaceDocumentV2 } from "../domain/model"
import { blobDescriptor } from "../attachments"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"

export type AttachmentReference = Pick<BlobDescriptor, "blobId" | "name" | "mediaType" | "size" | "hash">

export function workspaceBlobDescriptor(doc: WorkspaceDocumentV2, blobId: string, matches?: (value: BlobDescriptor) => boolean) {
  for (const entity of Object.values(doc.entities)) {
    const references = hasEntityKind(entity, "document")
      ? [entity.file]
      : hasEntityKind(entity, "artifact")
        ? [entity.pdf, entity.sourceMarkdown]
        : []
    for (const reference of references) {
      if (!reference) continue
      const descriptor = blobDescriptor(reference)
      if (descriptor?.blobId === blobId && (!matches || matches(descriptor))) return descriptor
    }
  }
  return undefined
}

export function assertWorkspaceAttachment(doc: WorkspaceDocumentV2, workspaceId: string, requested: AttachmentReference) {
  const matches = workspaceBlobDescriptor(doc, requested.blobId, current => current.name === requested.name &&
    current.mediaType === requested.mediaType && current.size === requested.size && (current.hash ?? "") === (requested.hash ?? ""))
  if (doc.id !== workspaceId || !matches) throw new Error("Attachment reference is missing or changed")
}
