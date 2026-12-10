import { BLOB_CHUNK_BYTES, createBlobDescriptorFromId, type BlobDescriptor, type BlobStorage } from "@meta-uber/mesh-blob"
import { blake3 } from "@noble/hashes/blake3.js"
import { bytesToHex } from "@noble/hashes/utils.js"

async function* fileSlices(file: File) {
  for (let offset = 0; offset < file.size; offset += BLOB_CHUNK_BYTES) {
    yield new Uint8Array(await file.slice(offset, Math.min(offset + BLOB_CHUNK_BYTES, file.size)).arrayBuffer())
  }
}

/** Hash then replay bounded File slices; persistence publishes only after a second complete digest check. */
export async function storeFileAttachment(store: BlobStorage, file: File): Promise<BlobDescriptor> {
  if (!file.size) throw new Error("File is empty")
  const hash = blake3.create()
  for await (const bytes of fileSlices(file)) hash.update(bytes)
  const descriptor = createBlobDescriptorFromId(`blake3:${bytesToHex(hash.digest())}`, file.size, file.name, file.type)
  await store.putStream(descriptor, fileSlices(file))
  return descriptor
}
export { preloadBlobStreamStorage } from "@meta-uber/mesh-blob/stream"
