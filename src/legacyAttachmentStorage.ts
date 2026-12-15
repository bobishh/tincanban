import { BLOB_CHUNK_BYTES, type BlobDescriptor } from "@meta-uber/mesh-blob"
import { BrowserMeshStore } from "@meta-uber/mesh-browser-store"
import { sha256Base64Url } from "./domain/identityCrypto"

const store = new BrowserMeshStore("tincanban-attachments-v1", ["blobs"])
const maxLegacyBytes = 8 * 1024 * 1024

/** Read the old IndexedDB format using its original SHA-256 identity. */
export async function readLegacyAttachment({ blobId, size }: BlobDescriptor): Promise<Uint8Array | undefined> {
  if (!/^sha256:[A-Za-z0-9_-]{43}$/.test(blobId) || !Number.isSafeInteger(size) || size < 1 || size > maxLegacyBytes) {
    return undefined
  }
  const raw = await store.get("blobs", `mesh-blob-stream-v1:${blobId}`)
  const bytes = raw === undefined ? await store.get("blobs", blobId) : await readLegacyChunks(raw, blobId, size)
  if (bytes === undefined) return undefined
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw new Error("Stored legacy attachment size mismatch")
  if (`sha256:${await sha256Base64Url(bytes)}` !== blobId) throw new Error("Stored legacy attachment digest mismatch")
  return bytes
}

async function readLegacyChunks(raw: unknown, blobId: string, size: number): Promise<Uint8Array> {
  if (typeof raw !== "string" || raw.length > 1024) throw new Error("Invalid legacy attachment manifest")
  const manifest = JSON.parse(raw) as { kind?: unknown; version?: unknown; blobId?: unknown;
    size?: unknown; transferId?: unknown; chunks?: unknown } | null
  const count = Math.ceil(size / BLOB_CHUNK_BYTES)
  if (manifest?.kind !== "mesh-blob-stream" || manifest.version !== 1 || manifest.blobId !== blobId ||
      manifest.size !== size || manifest.chunks !== count || typeof manifest.transferId !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(manifest.transferId)) throw new Error("Invalid legacy attachment manifest")
  const bytes = new Uint8Array(size)
  for (let index = 0; index < count; index++) {
    const part = await store.get("blobs", `mesh-blob-chunk-v1:${blobId}:${manifest.transferId}:${index}`)
    const offset = index * BLOB_CHUNK_BYTES
    if (!(part instanceof Uint8Array) || part.byteLength !== Math.min(BLOB_CHUNK_BYTES, size - offset)) {
      throw new Error("Stored legacy attachment chunk is missing or has the wrong size")
    }
    bytes.set(part, offset)
  }
  return bytes
}
