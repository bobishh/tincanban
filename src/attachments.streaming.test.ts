import { blake3HashFor } from "@meta-uber/mesh-blob"
import { fileReferenceSchema } from "./domain/entitySchemas"
import { IDBFactory } from "fake-indexeddb"
import { afterEach, expect, it, vi } from "vitest"
import type { LocalProfile } from "./domain/identity"

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("Given a peer sends bytes with the wrong digest, when remote delivery retries, then only the verified file reaches the cache", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.resetModules()
  const { fetchWorkspaceAttachment } = await import("./runtime/workspaceAttachmentDelivery")
  const { readStoredAttachment } = await import("./attachments")
  const profile = { identity: { personId: crypto.randomUUID() } } as LocalProfile
  const bytes = Uint8Array.of(1, 2, 3)
  const descriptor = { blobId: `blake3:${blake3HashFor(bytes)}`, name: "remote.bin", mediaType: "application/octet-stream", size: bytes.length }
  const read = (part: Uint8Array) => fetchWorkspaceAttachment({ getCurrentProfile: () => profile }, "workspace", descriptor, () => {}, async () => ({
    source: (async function* () { yield part })(), assertActive() {}, async ensureCurrent() {},
  }))
  await expect(read(Uint8Array.of(1, 2, 4))).rejects.toThrow("File unavailable")
  await expect(readStoredAttachment(descriptor)).resolves.toBeUndefined()
  await expect(read(bytes)).resolves.toEqual(bytes)
  await expect(readStoredAttachment(descriptor)).resolves.toEqual(bytes)
})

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
  const { readWorkspaceArchiveAttachment, importWorkspaceArchiveAttachment } = await import("./recovery/workspaceArchiveAttachments")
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
  expect(await readAttachment(file)).toBeUndefined()
  expect(await readWorkspaceArchiveAttachment(file)).toEqual(bytes)
  const imported = await importWorkspaceArchiveAttachment({
    blobId: `sha256:${file.sha256}`, size: file.byteLength, name: file.fileName, mediaType: file.mimeType,
  }, bytes)
  expect(imported).toMatchObject({ blobId: expect.stringMatching(/^blake3:[0-9a-f]{64}$/) })
  expect(await readAttachment(imported)).toEqual(bytes)
  await store.put("blobs", chunk, new Uint8Array(bytes.length))
  await expect(readWorkspaceArchiveAttachment(file)).rejects.toThrow("Saved attachment failed verification.")
  expect(fetcher).not.toHaveBeenCalled()
})
