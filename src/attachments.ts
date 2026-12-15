import type { BlobDescriptor, BlobStorage } from "@meta-uber/mesh-blob"
import { createBlobStreamVerifier, chunkBlobSource } from "@meta-uber/mesh-blob/stream"
import type { BlobByteSource } from "@meta-uber/mesh-blob/stream"
import type { FileReference } from "./domain/model"
import { blobDescriptor } from "./domain/filePresentation"
export { blobDescriptor, attachmentMediaType, attachmentName, attachmentSize } from "./domain/filePresentation"

let storage: Promise<BlobStorage> | undefined
const blobs = () => storage ??= import("./attachmentBlobStore").then(module => module.attachmentBlobStore)
  .catch(cause => { storage = undefined; throw cause })

let fetchAttachment: ((descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>) | undefined

export function configureAttachmentFetcher(
  fetcher: ((descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>) | undefined,
): void {
  fetchAttachment = fetcher
}

export async function storeAttachment(file: File): Promise<FileReference> {
  const descriptor = await (await import("./attachmentFileStream")).storeFileAttachment(await blobs(), file)
  const { blobId, size, name, mediaType } = descriptor
  return { blobId, size, name, mediaType }
}

export async function readAttachment(
  reference: FileReference,
): Promise<Uint8Array | undefined> {
  const descriptor = blobDescriptor(reference)
  if (!descriptor) return undefined
  if (descriptor.blobId.startsWith("sha256:")) {
    const { readLegacyAttachment } = await import("./legacyAttachmentStorage")
    return readLegacyAttachment(descriptor)
  }
  const local = await readStoredAttachment(descriptor)
  if (local || !fetchAttachment) return local
  const received = await fetchAttachment(descriptor)
  if (!received) return undefined
  const cached = await readStoredAttachment(descriptor)
  if (cached) return cached
  const { cacheAttachmentStream, fitsAttachmentCache } = await import("./attachmentBlobStore")
  if (fitsAttachmentCache(descriptor.size)) {
    await cacheAttachmentStream(descriptor, attachmentBytes(received))
  } else {
    const { verifyBlobBytes } = await import("@meta-uber/mesh-blob")
    await verifyBlobBytes(descriptor, received)
  }
  return received
}

export async function readStoredAttachment(
  descriptor: BlobDescriptor,
): Promise<Uint8Array | undefined> {
  const source = await readStoredAttachmentStream(descriptor)
  return source ? collectAttachmentBytes(descriptor, source) : undefined
}

export async function readStoredAttachmentStream(descriptor: BlobDescriptor): Promise<BlobByteSource | undefined> {
  const requested = structuredClone(descriptor)
  return readStoredAttachmentRange(requested, 0, requested.size)
}

export async function readStoredAttachmentRange(descriptor: BlobDescriptor, offset: number, length: number): Promise<BlobByteSource | undefined> {
  return (await blobs()).readRange(descriptor, offset, length)
}

export async function writeStoredAttachmentStream(descriptor: BlobDescriptor, source: BlobByteSource,
  ensureCurrent?: () => void): Promise<void> {
  const requested = structuredClone(descriptor)
  await (await blobs()).putStream(requested, source, { ensureCurrent })
}

export async function writeStoredAttachment(
  descriptor: BlobDescriptor,
  bytes: Uint8Array,
): Promise<void> {
  await writeStoredAttachmentStream(descriptor, attachmentBytes(bytes))
}

async function* attachmentBytes(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes
}

export async function collectAttachmentBytes(descriptor: BlobDescriptor, source: BlobByteSource): Promise<Uint8Array> {
  const verifier = createBlobStreamVerifier(descriptor)
  const bytes = new Uint8Array(descriptor.size)
  let offset = 0
  for await (const chunk of chunkBlobSource(source)) {
    verifier.update(chunk)
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  verifier.finish()
  return bytes
}
