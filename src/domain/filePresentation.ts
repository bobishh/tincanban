import type { FileReference } from "./entitySchemas"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"

export function blobDescriptor(reference: FileReference): BlobDescriptor | undefined {
  if ("blobId" in reference) {
    const { blobId, size, name, mediaType } = reference
    return { blobId, size, name, mediaType }
  }
  if (reference.type !== "blob") return undefined
  const blobId = reference.sha256 ? `sha256:${reference.sha256}` : reference.hash ? `blake3:${reference.hash}` : undefined
  if (!blobId) return undefined
  return { blobId, name: reference.fileName, mediaType: reference.mimeType, size: reference.byteLength }
}

export function attachmentName(reference: FileReference): string {
  return "blobId" in reference ? reference.name : reference.fileName
}

export function attachmentMediaType(reference: FileReference): string {
  return "blobId" in reference ? reference.mediaType : reference.type === "blob" ? reference.mimeType : "application/octet-stream"
}

export function attachmentSize(reference: FileReference): number | undefined {
  return "blobId" in reference ? reference.size : reference.type === "blob" ? reference.byteLength : undefined
}

export function isBlobReference(reference: FileReference | null | undefined): boolean {
  return !!reference && ("blobId" in reference || reference.type === "blob")
}
