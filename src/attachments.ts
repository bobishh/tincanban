import { BLOB_CHUNK_BYTES, type BlobDescriptor, type BlobStorage } from "@meta-uber/mesh-blob"
import { createBlobStreamDescriptor, createBlobStreamVerifier, chunkBlobSource } from "@meta-uber/mesh-blob/stream"
import type { BlobByteSource } from "@meta-uber/mesh-blob/stream"
import type { FileReference } from "./domain/model"
import { blobDescriptor } from "./domain/filePresentation"
export { blobDescriptor, attachmentMediaType, attachmentName, attachmentSize } from "./domain/filePresentation"

let storage: Promise<BlobStorage> | undefined
const blobs = () => storage ??= import("./attachmentBlobStore").then(module => module.attachmentBlobStore)
  .catch(cause => { storage = undefined; throw cause })

let fetchVerifiedAttachment: ((descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>) | undefined

/** Remote delivery verifies and caches the file before returning its bytes. */
export function configureAttachmentFetcher(
  fetcher: ((descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>) | undefined,
): void {
  fetchVerifiedAttachment = fetcher
}

export async function storeAttachment(file: File): Promise<FileReference> {
  if (!file.size) throw new Error("File is empty")
  const descriptor = await createBlobStreamDescriptor(fileSlices(file), file.size, file.name, file.type)
  await writeStoredAttachmentStream(descriptor, fileSlices(file))
  const { blobId, size, name, mediaType } = descriptor
  return { blobId, size, name, mediaType }
}

async function* fileSlices(file: File) {
  for (let offset = 0; offset < file.size; offset += BLOB_CHUNK_BYTES) {
    yield new Uint8Array(await file.slice(offset, Math.min(offset + BLOB_CHUNK_BYTES, file.size)).arrayBuffer())
  }
}

export async function readAttachment(
  reference: FileReference,
): Promise<Uint8Array | undefined> {
  const descriptor = blobDescriptor(reference)
  if (!descriptor || !descriptor.blobId.startsWith("blake3:")) return undefined
  return await readStoredAttachment(descriptor) ?? fetchVerifiedAttachment?.(descriptor)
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
