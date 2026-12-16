import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { bootstrapIdentity, resetIdentityStorageForTest, toBase64Url } from "../domain/identity"
import { openWorkspaceJournal, transactionDone, type StoredWorkspaceRevision, type StoredWorkspaceSnapshot } from "../storageJournal"
import type { BlindReplicaConfig } from "../product-replica"

const descriptor: BlobDescriptor = {
  blobId: "blob-1",
  size: 12,
  name: "fixture.txt",
  mediaType: "text/plain",
}

const mocks = vi.hoisted(() => ({
  readMirrorAttachments: vi.fn(),
  readRange: vi.fn(),
  dispatch: vi.fn(),
  syncMirror: vi.fn(),
  confirmedMirrorBlobs: vi.fn(),
  getReplicaConfigurations: vi.fn(),
  getWorkspaceAuthority: vi.fn(),
}))

vi.mock("./workspaceDocumentWorkerClient", () => ({
  readStoredWorkspaceMirrorAttachments: mocks.readMirrorAttachments,
}))

vi.mock("../attachments", () => ({
  readStoredAttachmentRange: mocks.readRange,
}))

vi.mock("./browserWorkspaceEngine", () => ({
  openBrowserWorkspaceEngine: vi.fn(async () => ({
    dispatch: mocks.dispatch,
    syncMirror: mocks.syncMirror,
    confirmedMirrorBlobs: mocks.confirmedMirrorBlobs,
  })),
}))

vi.mock("./privateReplicaRepository", () => ({
  getReplicaConfigurations: mocks.getReplicaConfigurations,
}))

vi.mock("./peerStore", () => ({
  peerStore: {
    getWorkspaceAuthority: mocks.getWorkspaceAuthority,
    getWorkspaceCredential: vi.fn(async () => null),
  },
}))

vi.mock("./workspaceRustyGuard", () => ({
  assertParticipantStorageAccess: vi.fn(async () => undefined),
}))

vi.mock("./workspaceRustyFetcher", () => ({
  workspaceRustyFetcher: vi.fn(() => vi.fn()),
}))

vi.mock("./peerHistoryBackupPublisher", () => ({
  createPeerHistoryBackupPublisher: vi.fn(() => ({ start: vi.fn() })),
}))

vi.mock("./workspaceMirrorCompaction", () => ({
  createWorkspaceMirrorCompaction: vi.fn(() => vi.fn(async () => undefined)),
}))

async function writeAdmittedBoard(workspaceId: string, revision: string, heads: string[]) {
  const db = await openWorkspaceJournal()
  const tx = db.transaction(["revisions", "snapshots"], "readwrite")
  const done = transactionDone(tx)
  tx.objectStore("revisions").put({
    id: workspaceId,
    workspaceId,
    revision,
    editorRevision: revision,
    workspaceEngine: { authorityFingerprint: "fp", configuration: "{}", bytes: "cp" },
  } satisfies StoredWorkspaceRevision)
  tx.objectStore("snapshots").put({
    id: workspaceId,
    workspaceId,
    title: "Board",
    archivedAt: null,
    ownerPersonId: "owner",
    heads,
    bytes: new Uint8Array([1]),
    savedAt: new Date().toISOString(),
  } satisfies StoredWorkspaceSnapshot)
  await done
}

beforeEach(() => {
  resetIdentityStorageForTest()
  vi.stubGlobal("window", { addEventListener: vi.fn(), location: { search: "" } })
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, optionsOrOp: unknown, maybeOp?: () => Promise<unknown>) =>
        (typeof optionsOrOp === "function" ? optionsOrOp : maybeOp!)(),
    },
  })
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  mocks.readMirrorAttachments.mockReset()
  mocks.readRange.mockReset()
  mocks.dispatch.mockReset()
  mocks.syncMirror.mockReset()
  mocks.confirmedMirrorBlobs.mockReset()
  mocks.getReplicaConfigurations.mockReset()
  mocks.getWorkspaceAuthority.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it("Given unchanged admitted board heads and already-queued/confirmed attachments, When Rusty polls repeatedly, Then skip redundant worker reads, queueBlob dispatches, and coverage rescans", async () => {
  const profile = await bootstrapIdentity("Poll owner")
  const workspaceId = "board-idle-poll"
  const config: BlindReplicaConfig = {
    origin: "https://rusty.example",
    scopeId: "scope-1",
    workspaceId,
    servicePublicKey: profile.identity.publicKey,
    readToken: "read-token",
    writeToken: "write-token",
    policyRevision: 1,
    keyEpoch: 1,
    contentKey: toBase64Url(new Uint8Array(32).fill(7)),
    cursor: 0,
    lastUploaded: "",
    purpose: "workspace",
  }
  await writeAdmittedBoard(workspaceId, "rev-1", ["head-1"])
  mocks.getReplicaConfigurations.mockResolvedValue([config])
  mocks.getWorkspaceAuthority.mockResolvedValue({ ownerPersonId: profile.identity.personId, genesisOwnerPersonId: profile.identity.personId })
  mocks.readMirrorAttachments.mockResolvedValue({ replicable: [descriptor], unsupported: [] })
  mocks.readRange.mockResolvedValue((async function* () { yield new Uint8Array(12) })())
  mocks.dispatch.mockResolvedValue(undefined)
  mocks.syncMirror.mockResolvedValue({ checked: true, complete: true, unavailableBlobs: new Set<string>(), archive: undefined })
  mocks.confirmedMirrorBlobs.mockResolvedValue(new Set([descriptor.blobId]))

  const coverageReports: unknown[] = []
  const { createWorkspaceMirrorReplica } = await import("./workspaceMirrorReplica")
  const replica = await createWorkspaceMirrorReplica(
    { getCurrentProfile: () => profile } as unknown as Parameters<typeof createWorkspaceMirrorReplica>[0],
    config,
    () => {},
    statuses => { coverageReports.push(statuses) },
  )

  await expect(replica.sync()).resolves.toBe(true)
  // Wait for initial async refreshCoverage microtasks to settle.
  await vi.waitFor(() => expect(coverageReports).toHaveLength(1))

  // Simulate transport-only revision bumps between idle polls (heads stay ["head-1"]).
  await writeAdmittedBoard(workspaceId, "rev-2", ["head-1"])
  await expect(replica.sync()).resolves.toBe(true)
  await writeAdmittedBoard(workspaceId, "rev-3", ["head-1"])
  await expect(replica.sync()).resolves.toBe(true)

  expect(mocks.readMirrorAttachments).toHaveBeenCalledTimes(1)
  expect(mocks.dispatch).toHaveBeenCalledTimes(1)
  expect(mocks.confirmedMirrorBlobs).toHaveBeenCalledTimes(1)

  // Now simulate an actual board edit changing heads -> must re-read attachments.
  await writeAdmittedBoard(workspaceId, "rev-4", ["head-2"])
  await expect(replica.sync()).resolves.toBe(true)
  await vi.waitFor(() => expect(coverageReports).toHaveLength(2))
  expect(mocks.readMirrorAttachments).toHaveBeenCalledTimes(2)
})
