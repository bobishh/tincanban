import { BLOB_CHUNK_BYTES, type BlobDescriptor } from "@meta-uber/mesh-blob"
import { BrowserMeshStore } from "@meta-uber/mesh-browser-store"
import { sha256Base64Url } from "../domain/identityCrypto"
import { blobDescriptor, readStoredAttachment, storeAttachment } from "../attachments"
import type { FileReference } from "../domain/model"

const store = new BrowserMeshStore("tincanban-attachments-v1", ["blobs"])
const maxArchivedBytes = 8 * 1024 * 1024

/** Verify the stored bytes against the digest preserved in the archive. */
async function readArchivedAttachment({ blobId, size }: BlobDescriptor): Promise<Uint8Array | undefined> {
  if (!/^sha256:[A-Za-z0-9_-]{43}$/.test(blobId) || !Number.isSafeInteger(size) || size < 1 || size > maxArchivedBytes) {
    return undefined
  }
  const raw = await store.get("blobs", `mesh-blob-stream-v1:${blobId}`)
  const bytes = raw === undefined ? await store.get("blobs", blobId) : await readArchivedChunks(raw, blobId, size)
  if (bytes === undefined) return undefined
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw new Error("Saved attachment has the wrong size.")
  if (`sha256:${await sha256Base64Url(bytes)}` !== blobId) throw new Error("Saved attachment failed verification.")
  return bytes
}

async function readArchivedChunks(raw: unknown, blobId: string, size: number): Promise<Uint8Array> {
  if (typeof raw !== "string" || raw.length > 1024) throw new Error("Saved attachment record could not be read.")
  const manifest = JSON.parse(raw) as { kind?: unknown; version?: unknown; blobId?: unknown;
    size?: unknown; transferId?: unknown; chunks?: unknown } | null
  const count = Math.ceil(size / BLOB_CHUNK_BYTES)
  if (manifest?.kind !== "mesh-blob-stream" || manifest.version !== 1 || manifest.blobId !== blobId ||
      manifest.size !== size || manifest.chunks !== count || typeof manifest.transferId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(manifest.transferId)) throw new Error("Saved attachment record could not be read.")
  const bytes = new Uint8Array(size)
  for (let index = 0; index < count; index++) {
    const part = await store.get("blobs", `mesh-blob-chunk-v1:${blobId}:${manifest.transferId}:${index}`)
    const offset = index * BLOB_CHUNK_BYTES
    if (!(part instanceof Uint8Array) || part.byteLength !== Math.min(BLOB_CHUNK_BYTES, size - offset)) {
      throw new Error("Part of the saved attachment is missing or damaged.")
    }
    bytes.set(part, offset)
  }
  return bytes
}


/** The explicit archive export can copy a historical file from its original local store. */
export async function readWorkspaceArchiveAttachment(reference: FileReference): Promise<Uint8Array | undefined> {
  const descriptor = blobDescriptor(reference)
  if (!descriptor) return
  if (descriptor.blobId.startsWith("sha256:")) return readArchivedAttachment(descriptor)
  return readStoredAttachment(descriptor)
}

export async function importWorkspaceArchiveAttachment(descriptor: BlobDescriptor, bytes: Uint8Array): Promise<FileReference> {
  if (bytes.length !== descriptor.size || descriptor.blobId !== `sha256:${await sha256Base64Url(bytes)}`) {
    throw new Error("Archived attachment failed SHA-256 verification")
  }
  return storeAttachment(new File([Uint8Array.from(bytes)], descriptor.name, { type: descriptor.mediaType }))
}
