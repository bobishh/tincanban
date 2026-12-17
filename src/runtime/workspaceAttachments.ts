import { validateBlobDescriptor, type BlobDescriptor } from "@meta-uber/mesh-blob"
import { blobDescriptor } from "../attachments"
import { hasEntityKind, type FileReference, type WorkspaceDocumentV2 } from "../domain/model"
import { free } from "@automerge/automerge/slim"
import { loadWorkspaceEngineDocument } from "./workspaceEngineCheckpoint"

const maximumWorkspaceAttachments = 1024

/** Enumerate portable attachment metadata; local paths and transport tickets are never upload inputs. */
export async function inspectWorkspaceFiles(workspaceId: string) {
  const saved = await loadWorkspaceEngineDocument(workspaceId)
  if (!saved) return null
  try { return { heads: saved.heads, files: listWorkspaceMirrorAttachments(saved.doc).replicable } }
  finally { free(saved.doc) }
}

export type WorkspaceMirrorAttachments = { replicable: BlobDescriptor[]; unsupported: BlobDescriptor[] }

/** Old file references are part of signed board history, even when Rusty cannot carry their bytes. */
export function listWorkspaceMirrorAttachments(document: WorkspaceDocumentV2): WorkspaceMirrorAttachments {
  const replicable: BlobDescriptor[] = []
  const unsupported: BlobDescriptor[] = []
  for (const { descriptor, legacy } of collectWorkspaceAttachments(document)) {
    try { replicable.push(validateBlobDescriptor(descriptor)) }
    catch (error) {
      if (!legacy) throw error
      unsupported.push(descriptor)
    }
  }
  return { replicable, unsupported }
}

function collectWorkspaceAttachments(document: WorkspaceDocumentV2) {
  const descriptors = new Map<string, { descriptor: BlobDescriptor; legacy: boolean }>()
  for (const entity of Object.values(document.entities)) {
    const references = hasEntityKind(entity, "document") ? [entity.file]
      : hasEntityKind(entity, "artifact") ? [entity.pdf, entity.sourceMarkdown]
        : []
    for (const reference of references) {
      if (!isFileReference(reference)) continue
      const descriptor = blobDescriptor(reference)
      if (!descriptor) continue
      const key = descriptorIdentity(descriptor)
      const legacy = !("blobId" in reference)
      if (!legacy || !descriptors.has(key)) descriptors.set(key, { descriptor, legacy })
      if (descriptors.size > maximumWorkspaceAttachments) {
        throw new Error(`Workspace attachment count exceeds ${maximumWorkspaceAttachments}`)
      }
    }
  }
  return [...descriptors.values()].sort((left, right) => compareDescriptors(left.descriptor, right.descriptor))
}

function isFileReference(value: unknown): value is FileReference {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function descriptorIdentity(descriptor: BlobDescriptor): string {
  return JSON.stringify([descriptor.blobId, descriptor.name, descriptor.mediaType, descriptor.size])
}

function compareDescriptors(left: BlobDescriptor, right: BlobDescriptor): number {
  return compareStrings(left.blobId, right.blobId) || compareStrings(left.name, right.name) ||
    compareStrings(left.mediaType, right.mediaType) || left.size - right.size
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
