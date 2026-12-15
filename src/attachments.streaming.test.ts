import { blake3HashFor } from "@meta-uber/mesh-blob"
import { fileReferenceSchema } from "./domain/entitySchemas"
import { IDBFactory } from "fake-indexeddb"
import { afterEach, expect, it, vi } from "vitest"

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("Given a selected file, when attached, then hash and persist bounded slices without reading the whole File buffer", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.resetModules()
  const { storeAttachment, readAttachment } = await import("./attachments")
  const bytes = new Uint8Array(256 * 1024 + 17).fill(31)
  const file = new File([bytes], "streamed.txt", { type: "text/plain" })
  const whole = vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("Whole file read forbidden"))
  const slices = vi.spyOn(file, "slice")
  const reference = await storeAttachment(file)
  expect(reference).toEqual({ blobId: `blake3:${blake3HashFor(bytes)}`, name: "streamed.txt", mediaType: "text/plain", size: bytes.length })
  expect(fileReferenceSchema.parse(reference)).toEqual(reference)
  expect(whole).not.toHaveBeenCalled()
  expect(slices).toHaveBeenCalledTimes(4)
  expect(slices.mock.calls.every(([start, end]) => (end ?? 0) - (start ?? 0) <= 256 * 1024)).toBe(true)
  expect(await readAttachment(reference)).toEqual(bytes)
})

it("Given an attachment written by the old SHA-256 store, when opened, then read the verified bytes from the original browser data", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.resetModules()
  const { BrowserMeshStore } = await import("@meta-uber/mesh-browser-store")
  const { sha256Base64Url } = await import("./domain/identityCrypto")
  const { configureAttachmentFetcher, readAttachment } = await import("./attachments")
  const bytes = new TextEncoder().encode("Saved by the previous attachment writer")
  const sha256 = await sha256Base64Url(bytes)
  const blobId = `sha256:${sha256}`
  const file = { type: "blob" as const, sha256, byteLength: bytes.length,
    fileName: "legacy.txt", mimeType: "text/plain" }
  const store = new BrowserMeshStore("tincanban-attachments-v1", ["blobs"])
  await store.put("blobs", `mesh-blob-stream-v1:${blobId}`, JSON.stringify({
    kind: "mesh-blob-stream", version: 1, blobId, size: bytes.length, transferId: "saved", chunks: 1,
  }))
  const chunk = `mesh-blob-chunk-v1:${blobId}:saved:0`
  await store.put("blobs", chunk, bytes)
  const fetcher = vi.fn()
  configureAttachmentFetcher(fetcher)
  expect(await readAttachment(file)).toEqual(bytes)
  await store.put("blobs", chunk, new Uint8Array(bytes.length))
  await expect(readAttachment(file)).rejects.toThrow("Saved attachment failed verification.")
  expect(fetcher).not.toHaveBeenCalled()
})
