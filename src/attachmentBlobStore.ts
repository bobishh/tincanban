import { OpfsBlobCache, OpfsBlobStore, type BlobStorage } from "@meta-uber/mesh-blob"

let local: Promise<BlobStorage> | undefined
let cache: Promise<BlobStorage> | undefined
const cacheBytes = 256 * 1024 * 1024

async function openLocalStore(): Promise<BlobStorage> {
  if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") return OpfsBlobStore.open()
  if (typeof process !== "undefined" && process.versions?.node) {
    const [{ MeshBlobStore }, { BrowserMeshStore }] = await Promise.all([
      import("@meta-uber/mesh-blob"), import("@meta-uber/mesh-browser-store"),
    ])
    return new MeshBlobStore(new BrowserMeshStore("tincanban-attachments", ["blobs"]))
  }
  throw new Error("This browser does not support local file storage")
}

function localStore(): Promise<BlobStorage> {
  return local ??= openLocalStore().catch(error => { local = undefined; throw error })
}

function remoteCache(): Promise<BlobStorage> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return localStore()
  return cache ??= OpfsBlobCache.open(cacheBytes).catch(error => { cache = undefined; throw error })
}

export const attachmentBlobStore: BlobStorage = {
  async putStream(descriptor, source, options) {
    await (await localStore()).putStream(descriptor, source, options)
  },
  async readRange(descriptor, offset, length) {
    return await (await localStore()).readRange(descriptor, offset, length) ??
      (await remoteCache()).readRange(descriptor, offset, length)
  },
}

export function cacheAttachmentStream(...args: Parameters<BlobStorage["putStream"]>): Promise<void> {
  return remoteCache().then(store => store.putStream(...args))
}

export function fitsAttachmentCache(size: number): boolean {
  return OpfsBlobCache.fits(size, cacheBytes)
}
