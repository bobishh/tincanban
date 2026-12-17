import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, expect, it, vi } from "vitest"
import { sha256Base64Url } from "@meta-uber/mesh-identity"
import type { WireHistoryBaseline } from "../product-replica/historyBaselineReceiver"
import { BrowserMeshStore } from "@meta-uber/mesh-browser-store"
import { listWorkspaceHistoryPublications } from "./historyBaselinePublicationRepository"

afterEach(() => vi.unstubAllGlobals())

it("Lists an existing Rusty archive for explicit recovery without rewriting its signed bytes or keys", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  const workspaceId = "board-with-retained-history"
  const scopeId = "scope-history", digest = "A".repeat(43), signedJson = "YWJj"
  const context = { workspaceId, historyEpoch: 1, indexId: "basis-document" }
  const wire: WireHistoryBaseline = { version: 1, signedJson, basis: {
    context,
    reference: { kind: "workspace-history-bytes", version: 1,
      root: { objectId: digest, height: 0, count: 1, first: "0000000000000000", last: "0000000000000000" }, byteLength: 4, partCount: 1 },
    locatorRoot: { kind: "workspace-history-locator-root", version: 1,
      context: { ...context, indexId: "archive-locators" },
      root: { objectId: digest, ciphertextId: digest, height: 0, count: 1,
        first: digest, last: digest } },
    coverage: { payload: { kind: "blind-archive-coverage-aggregate-receipt", version: 1, serviceId: digest,
      scopeId, policyRevision: 1, requestId: "coverage-request-0001", archiveRootId: digest, height: 1,
      objectCount: 1, firstObjectId: digest, lastObjectId: digest, setDigest: digest, rootCovered: true },
      signerKeyId: digest, signature: "A".repeat(86) },
  } }
  const publicationId = "00000000-0000-4000-8000-000000000001"
  const key = `meta-mesh.history-publication.v1.${await sha256Base64Url(new TextEncoder().encode(workspaceId))}.${workspaceId}.${publicationId}`
  const publication = { kind: "workspace-history-publication", version: 1, workspaceId, publicationId, wire,
    savedAt: "2026-01-01T00:00:00.000Z", preparations: [{ workspaceId, transitionId: publicationId }] }
  const raw = JSON.stringify(publication)
  const storage = new BrowserMeshStore("tincanban-history-preparations-v1", ["records"])
  await storage.compareAndSwap([{ store: "records", key, expected: undefined }],
    [{ type: "put", store: "records", key, value: raw }])

  await expect(listWorkspaceHistoryPublications(workspaceId)).resolves.toEqual([publication])
  expect(await storage.get("records", key)).toBe(raw)
  expect(await storage.scan("records", "meta-mesh.history-publication-head.v1.", undefined, 64))
    .toMatchObject({ entries: [] })
})
