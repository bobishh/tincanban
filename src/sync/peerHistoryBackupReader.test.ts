import { afterEach, expect, test, vi } from "vitest"
import { IDBFactory } from "fake-indexeddb"
import { createPeerHistoryBackupReader } from "./peerHistoryBackupReader"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { withPrivateReplicaOperation } from "./privateReplicaOperation"
import type { BlindReplicaConfig } from "../product-replica/config"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"

vi.mock("./privateReplicaRepository", () => ({
  getReplicaConfigurations: vi.fn(),
  getPrivateReplicaProgress: async () => ({}),
}))

afterEach(() => vi.unstubAllGlobals())

test("Given a board arrives before its archive route, when retrying after delivery, then the open reader uses the saved route", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  const digest = "a".repeat(42) + "A"
  const personId = "owner", workspaceId = "board"
  const config: BlindReplicaConfig = { workspaceId, origin: "http://127.0.0.1:8080", scopeId: "scope",
    servicePublicKey: digest, readToken: "read", writeToken: "write", contentKey: digest,
    keyEpoch: 1, policyRevision: 1, cursor: 0, lastUploaded: "" }
  vi.mocked(getReplicaConfigurations).mockResolvedValue([config])
  const fetchObject = vi.fn(async () => Response.json({ message: "Archive object unavailable" }, { status: 404 }))
  const reader = createPeerHistoryBackupReader({ workspaceId, personId, activeId: Promise.resolve(digest),
    ensureCurrent: () => {}, guard: async () => {},
    download: (source, id) => createArchiveRemote(source, { fetch: fetchObject, ensureCurrent: () => {} }).download(id) })
  expect(await reader.readBaseline(digest)).toBeUndefined()
  await createPeerHistoryBackupRepository(personId, config, () => {}).write(digest, {
    version: 1, keyEpoch: 1, entries: [{ baselineId: digest,
      baseline: { signedId: digest, documentLength: 1, documentParts: [digest] },
      root: { kind: "workspace-history-locator-root", version: 1, context: { workspaceId, historyEpoch: 1, indexId: "archive-locators" },
        root: { objectId: digest, ciphertextId: digest, height: 0, count: 1, first: digest, last: digest } },
    }],
  })
  await expect(reader.readBaseline(digest)).rejects.toThrow("Rusty archive HTTP 404")
  expect(fetchObject).toHaveBeenCalledOnce()
})

test("Given a Rusty sync pass is still delivering the archive route, when history is requested, then wait for that pass before giving up on the backup", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  const digest = "b".repeat(42) + "E"
  const personId = "owner", workspaceId = "board-inflight"
  const config: BlindReplicaConfig = { workspaceId, origin: "http://127.0.0.1:8080", scopeId: "scope-inflight",
    servicePublicKey: digest, readToken: "read", writeToken: "write", contentKey: digest,
    keyEpoch: 1, policyRevision: 1, cursor: 0, lastUploaded: "" }
  vi.mocked(getReplicaConfigurations).mockResolvedValue([config])
  const fetchObject = vi.fn(async () => Response.json({ message: "Archive object unavailable" }, { status: 404 }))
  const reader = createPeerHistoryBackupReader({ workspaceId, personId, activeId: Promise.resolve(digest),
    ensureCurrent: () => {}, guard: async () => {},
    download: (source, id) => createArchiveRemote(source, { fetch: fetchObject, ensureCurrent: () => {} }).download(id) })

  const releaseMirror = Promise.withResolvers<void>()
  const mirrorPass = withPrivateReplicaOperation(personId, config, async () => {
    await releaseMirror.promise
    await createPeerHistoryBackupRepository(personId, config, () => {}).write(digest, {
      version: 1, keyEpoch: 1, entries: [{ baselineId: digest,
        baseline: { signedId: digest, documentLength: 1, documentParts: [digest] },
        root: { kind: "workspace-history-locator-root", version: 1, context: { workspaceId, historyEpoch: 1, indexId: "archive-locators" },
          root: { objectId: digest, ciphertextId: digest, height: 0, count: 1, first: digest, last: digest } },
      }],
    })
  })

  const reading = reader.readBaseline(digest)
  await new Promise(resolve => setTimeout(resolve, 25))
  releaseMirror.resolve()
  await mirrorPass
  await expect(reading).rejects.toThrow("Rusty archive HTTP 404")
  expect(fetchObject).toHaveBeenCalledOnce()
})
