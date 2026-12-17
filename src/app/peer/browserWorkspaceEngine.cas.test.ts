import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { openWorkspaceJournal, readWorkspaceAdmission, readCommittedWorkspaceProjection, readWorkspaceEngineCheckpoint,
  requestResult, transactionDone, type StoredWorkspaceRevision } from "../../storageJournal"
import { defaultStorage, setStorageFailureHookForTest } from "../../storage"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { refreshWorkspaceEngineAuthority } from "../../runtime/workspaceEngineJournal"
import { ReplicaProgressConflictError } from "../rusty/replicationErrors"
import { evaluateWorkspaceCheckpoint, workspaceCheckpointProjection, workspaceEngineIdentityConfiguration } from "../../runtime/workspaceEnginePolicy"
import { persistRuntimeCheckpoint } from "../../runtime/workspaceCommit"
import type * as WorkspaceEnginePolicy from "../../runtime/workspaceEnginePolicy"
import { toBase64Url } from "../../domain/identity"
import { createReceivedHistoryBaselineRepository } from "../../recovery/receivedHistoryBaselineRepository"
import { peerStore } from "./peerStore"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"

const evalSpy = vi.hoisted(() => vi.fn())

vi.mock("../../runtime/workspaceEnginePolicy", async importOriginal => ({
  ...await importOriginal<typeof WorkspaceEnginePolicy>(),
  evaluateWorkspaceCheckpoint: vi.fn(),
}))

vi.mock("../../runtime/workspaceEngineWorkerClient", () => ({
  evaluateWorkspaceInWorker: evalSpy,
}))

vi.mock("../../runtime/workspaceEngineJournal", () => ({
  refreshWorkspaceEngineAuthority: vi.fn(async () => undefined),
}))

beforeEach(() => {
  resetIdentityStorageForTest()
  vi.stubGlobal("navigator", { locks: { request: (_name: string, op: () => Promise<unknown>) => op() } })
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  evalSpy.mockReset()
  vi.mocked(evaluateWorkspaceCheckpoint).mockReset()
  vi.mocked(refreshWorkspaceEngineAuthority).mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function openRuntime(recoveryDigest?: (bytes: string) => string) {
  const profile = await bootstrapIdentity("Contention owner")
  const workspace = crypto.randomUUID()
  const database = await openWorkspaceJournal()
  const writeRow = async (revision: string, bytes: string, authorityFingerprint = "fp") => {
    const tx = database.transaction("revisions", "readwrite")
    const done = transactionDone(tx)
    tx.objectStore("revisions").put({
      id: workspace,
      workspaceId: workspace,
      revision,
      editorHeads: ["fixture-head"],
      workspaceEngine: { authorityFingerprint, configuration: "{}", bytes },
    } satisfies StoredWorkspaceRevision)
    await done
  }
  await writeRow("rev-0", "cp-0")
  const reopen = (restore = false) => openBrowserWorkspaceEngine({
    workspace,
    profile,
    genesisOwner: profile.identity.personId,
    recoveryDigest, restore,
    assertActive: () => {},
    notify: () => {},
    connect: async () => { throw new Error("unused") },
    handshake: () => undefined,
  })
  const runtime = await reopen()
  expect(runtime).toBeDefined()
  return { runtime: runtime!, reopen, workspace, writeRow, database, profile }
}

it("Given an unchanged workspace revision, when a network tick commits, then it prepares authority only once", async () => {
  const { runtime } = await openRuntime()
  vi.mocked(refreshWorkspaceEngineAuthority).mockClear()
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "cp-next", effects: [] }))
  await runtime.dispatch({ type: "tickPeers" }, { project: false })
  expect(evalSpy).toHaveBeenCalledOnce()
  expect(refreshWorkspaceEngineAuthority).toHaveBeenCalledOnce()
})

it("Given quarantined evidence, when changing review visibility, then keep the checkpoint and projection and retry without rewriting", async () => {
  const { workspace, database, profile } = await openRuntime()
  await persistRuntimeCheckpoint(database, workspace, "rev-0", { kind: "advance", bytes: "cp-review", checkWrite() {},
    projection: { bytes: Uint8Array.of(9), heads: ["saved"], state: { id: workspace, title: "Review", ownerPersonId: profile.identity.personId } },
    reviewPending: true }, () => {})
  vi.mocked(evaluateWorkspaceCheckpoint).mockReturnValue({ checkpoint: "", reviewEvidence: { rawDocument: [8], admittedDocument: [9],
    decisions: [{ hash: "quarantined", status: { type: "quarantined", reason: "revoked" } }] } })
  const dismiss = (value: boolean) => defaultStorage.withWorkspaceTransaction(workspace, tx => tx.setReviewDismissal("quarantined", value))
  const before = await defaultStorage.readWorkspaceRevision(workspace)
  setStorageFailureHookForTest(true)
  try { await expect(dismiss(true)).rejects.toThrow("Storage failure injected") }
  finally { setStorageFailureHookForTest(false) }
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(before)

  const read = vi.spyOn(IDBObjectStore.prototype, "get")
  try {
    await dismiss(true)
    expect(read.mock.contexts.map(store => (store as IDBObjectStore).name).filter(name => name === "revisions" || name === "snapshots"))
      .toEqual(["revisions", "snapshots"])
  } finally { read.mockRestore() }
  const hidden = await defaultStorage.readWorkspaceRevision(workspace)
  expect(hidden).not.toBe(before)
  expect(await defaultStorage.loadCausalEvidence(workspace)).toMatchObject({ dismissedHashes: ["quarantined"] })
  await dismiss(true)
  expect(await defaultStorage.readWorkspaceRevision(workspace)).toBe(hidden)
  await dismiss(false)
  expect(await defaultStorage.loadCausalEvidence(workspace)).toMatchObject({ dismissedHashes: [] })
  expect(await readWorkspaceEngineCheckpoint(workspace)).toMatchObject({ bytes: "cp-review", reviewPending: true })
  expect(await readCommittedWorkspaceProjection(workspace)).toMatchObject({ heads: ["saved"], bytes: Uint8Array.of(9) })
  expect(await readWorkspaceAdmission(workspace)).toMatchObject({ heads: ["saved"], reviewEmpty: false })
})

it("Given an authority update during evaluation, when a network tick commits, then discard the stale result and retry on current authority", async () => {
  const { runtime, workspace, profile } = await openRuntime()
  vi.mocked(refreshWorkspaceEngineAuthority).mockClear()
  evalSpy.mockImplementationOnce(async () => {
    await defaultStorage.withWorkspaceAuthorityMutation(workspace, context => context.write(async () => {
      vi.mocked(refreshWorkspaceEngineAuthority).mockResolvedValueOnce({
        checkpoint: { authorityFingerprint: "updated-rights", configuration: "{}", bytes: "cp-new-authority", reviewPending: undefined },
        projection: workspaceCheckpointProjection({ editorDocument: [7], editorHeads: ["filtered-head"], historyBaselineId: null,
          state: { id: workspace, title: "Current board", ownerPersonId: profile.identity.personId } }),
      })
    }))
    return JSON.stringify({ checkpoint: "cp-stale", effects: [] })
  }).mockResolvedValueOnce(JSON.stringify({ checkpoint: "cp-current", effects: [] }))
  await runtime.dispatch({ type: "tickPeers" }, { project: false })
  expect(evalSpy.mock.calls.map(([, , checkpoint]) => checkpoint)).toEqual(["cp-0", "cp-new-authority"])
  expect(refreshWorkspaceEngineAuthority).toHaveBeenCalledTimes(2)
  expect(await defaultStorage.readAdmittedEditorState(workspace)).toMatchObject({ current: true, heads: ["filtered-head"] })
  expect(await readCommittedWorkspaceProjection(workspace)).toMatchObject({ title: "Current board", bytes: Uint8Array.of(7) })

})

it("Given a saved projection with current access, when reopening, then attach peers from the index without loading the checkpoint or reevaluating authority", async () => {
  const { reopen, workspace, database, profile } = await openRuntime()
  const authority = { version: 1 as const, workspaceId: workspace, genesisOwnerPersonId: profile.identity.personId,
    ownerPersonId: profile.identity.personId, ownerPublicKey: profile.identity.publicKey,
    ownerCertificates: [profile.certificate], epoch: 1, updatedAt: new Date().toISOString(), catalog: {} }
  await peerStore.putWorkspaceAuthority(authority)
  const doc = { id: workspace, ownerPersonId: profile.identity.personId, title: "Saved projection" }
  const { fingerprint } = await localWorkspaceAdmissionAuthority(doc)
  const configuration = JSON.stringify(workspaceEngineIdentityConfiguration(profile, 1))
  await persistRuntimeCheckpoint(database, workspace, "rev-0", { kind: "advance", bytes: "cp-admitted", authorityFingerprint: fingerprint,
    configuration, checkWrite() {},
    projection: { bytes: Uint8Array.of(7), heads: ["saved"], state: doc }, reviewPending: false }, () => {})
  const read = vi.spyOn(IDBObjectStore.prototype, "get")
  let runtime: Awaited<ReturnType<typeof reopen>> | undefined
  vi.mocked(refreshWorkspaceEngineAuthority).mockClear()
  try {
    expect(await defaultStorage.readWorkspaceOwner(workspace)).toBe(doc.ownerPersonId)
    expect(await readWorkspaceAdmission(workspace)).toMatchObject({ reviewEmpty: true })
    read.mockClear()
    runtime = await reopen(true)
    expect(runtime).toBeDefined()
    expect(read.mock.contexts.some(store => (store as IDBObjectStore).name === "revisions")).toBe(false)
    expect(refreshWorkspaceEngineAuthority).not.toHaveBeenCalled()

    evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "cp-needs-review", effects: [], reviewPending: true }))
    await runtime!.dispatch({ type: "tickPeers" }, { project: false })
    expect(refreshWorkspaceEngineAuthority).toHaveBeenCalledOnce()
    expect(evalSpy).toHaveBeenCalledExactlyOnceWith(configuration, "null", "cp-admitted", expect.any(String), expect.any(Number))
  } finally { read.mockRestore() }
  expect(await readWorkspaceAdmission(workspace)).toMatchObject({ heads: ["saved"], reviewEmpty: false })

  await persistRuntimeCheckpoint(database, workspace, (await defaultStorage.readWorkspaceRevision(workspace))!,
    { kind: "advance", bytes: "cp-stale-authority", authorityFingerprint: "old-authority", checkWrite() {} }, () => {})
  vi.mocked(refreshWorkspaceEngineAuthority).mockRejectedValueOnce(new Error("Authority boundary pending"))
  await expect(runtime!.dispatch({ type: "tickPeers" }, { project: false })).rejects.toThrow("Authority boundary pending")

  await defaultStorage.withWorkspaceAuthorityMutation(workspace, context => context.write(async () => {}))
  expect(await defaultStorage.readAdmittedEditorState(workspace)).toMatchObject({ current: false })
})

it("Given a received archive, when the checkpoint commits, then retain the proof only in the checkpoint and read it on demand", async () => {
  const { runtime, workspace, database, profile } = await openRuntime()
  const baselineId = "A".repeat(43)
  const proof = new Uint8Array([5, 6])
  const signed = toBase64Url(new TextEncoder().encode(JSON.stringify({ payload: { workspaceId: workspace, baselineId } })))
  const lineage = [{ signed, document: toBase64Url(new Uint8Array([1, 2])), objects: { "proof": toBase64Url(proof) } }]
  evalSpy.mockResolvedValue(JSON.stringify({ checkpoint: "cp-with-archive", effects: [], historyBaselineId: baselineId,
    editorDocument: [1, 2], editorHeads: ["head"], state: { id: workspace, title: "Board", ownerPersonId: profile.identity.personId } }))
  await runtime.dispatch({ type: "tickPeers" }, { project: false })
  const transaction = database.transaction(["revisions", "receivedBaselines", "historyProgress"])
  const done = transactionDone(transaction)
  const [revision, rows] = await Promise.all([
    requestResult(transaction.objectStore("revisions").get(workspace)),
    requestResult(transaction.objectStore("receivedBaselines").index("workspaceId").getAll(workspace)),
  ])
  await done
  expect(revision.workspaceEngine.bytes).toBe("cp-with-archive")
  expect(rows).toEqual([])
  expect((await readCommittedWorkspaceProjection(workspace))?.receivedHistory?.baselineId).toBe(baselineId)
  expect(evaluateWorkspaceCheckpoint).not.toHaveBeenCalled()
  vi.mocked(evaluateWorkspaceCheckpoint).mockReturnValue({ checkpoint: "cp-with-archive", historyLineage: lineage })
  const repository = createReceivedHistoryBaselineRepository(workspace, () => {})
  expect(await repository.readActive()).toMatchObject({ baselineId, peerProofs: { objects: [{ objectId: "proof", bytes: proof }] } })
  expect(await repository.readArchiveRecords()).toMatchObject([{ baselineId }])
})

it("Given continuous revision contention on checkpoint compareAndSet, When the engine transitions, Then bound retries and throw ReplicaProgressConflictError instead of looping forever", async () => {
  const { runtime, writeRow } = await openRuntime()
  let evaluations = 0
  evalSpy.mockImplementation(async () => {
    evaluations += 1
    // Simulate another writer committing a newer revision while WASM ran.
    await writeRow(`rev-concurrent-${evaluations}`, `cp-concurrent-${evaluations}`)
    if (evaluations > 20) throw new Error("Unbounded CAS loop detected")
    return JSON.stringify({ checkpoint: `cp-next-${evaluations}`, state: null, effects: [] })
  })

  await expect(runtime.dispatch({ type: "tickMirror", send: false })).rejects.toBeInstanceOf(ReplicaProgressConflictError)
  expect(evaluations).toBeLessThanOrEqual(8)
})


it("Given concurrent route announcements for the same board, when registering them, then serialize only route commits and skip editor projection", async () => {
  const { runtime, workspace } = await openRuntime()
  const locks = new Map<string, Promise<unknown>>()
  vi.stubGlobal("navigator", { locks: { request(name: string, operation: () => Promise<unknown>) {
    const next = (locks.get(name) ?? Promise.resolve()).then(operation)
    locks.set(name, next)
    return next
  } } })
  evalSpy.mockImplementation(async (_config, _initial, checkpoint: string, request: string) => {
    const { event, includeEditorDocument } = JSON.parse(request) as { event: { endpoint: string }; includeEditorDocument?: boolean }
    expect(includeEditorDocument).not.toBe(true)
    return JSON.stringify({ checkpoint: checkpoint + event.endpoint, effects: [] })
  })
  await Promise.all(["a", "b", "c"].map(endpoint => runtime.dispatch({ type: "peerRoute", endpoint }, { project: false })))
  expect(evalSpy).toHaveBeenCalledTimes(3)
  expect((await readWorkspaceEngineCheckpoint(workspace))?.bytes).toBe("cp-0abc")
})

it("Given a read-only mirror, when requesting a range, then load one checkpoint and reject a switched device before the next request", async () => {
  const { database, workspace, profile } = await openRuntime()
  const configuration = workspaceEngineIdentityConfiguration(profile, 1)
  const replace = (revision: string, localDevice: string) => persistRuntimeCheckpoint(database, workspace, revision,
    { kind: "advance", bytes: "cp-file", configuration: JSON.stringify({ ...configuration, localDevice }), checkWrite() {} }, () => {})
  const saved = await replace("rev-0", profile.device.deviceId)
  const descriptor = { name: "file", mediaType: "text/plain", size: 12, blobId: `blake3:${"a".repeat(64)}` }
  evalSpy.mockResolvedValue(JSON.stringify({ transferAllowed: true, effects: [] }))
  const read = vi.spyOn(IDBObjectStore.prototype, "get")
  try {
    const runtime = await openBrowserWorkspaceEngine({ workspace, profile, readOnly: true,
      mirror: { scopeId: "scope", keyEpoch: 1, key: Array(32).fill(0), history: {}, servicePublicKey: "key", policyRevision: 1 },
      handshake: () => undefined, notify() {}, assertActive() {}, connect: async () => { throw new Error("Unexpected connection") } })
    const probe = () => runtime!.readBlobRange(descriptor, 0, 0, { source: "mirror" })[Symbol.asyncIterator]().next()
    await expect(probe()).resolves.toMatchObject({ done: true })
    expect(read.mock.contexts.filter(store => (store as IDBObjectStore).name === "revisions")).toHaveLength(1)
    await replace(saved.updated!.revision, "other-device")
    await expect(probe()).rejects.toThrow("different device")
    expect(evalSpy).toHaveBeenCalledOnce()
  } finally { read.mockRestore() }
})

it("Given a repeated peer frame, when the engine returns the same checkpoint, then use revision keys and reload on a concurrent change", async () => {
  const { runtime, writeRow } = await openRuntime()
  evalSpy.mockImplementation(async (_config, _initial, checkpoint: string) => JSON.stringify({ checkpoint, effects: [] }))
  const receive = () => runtime.dispatch({ type: "peerFrame" }, { project: false })
  await receive()
  const read = vi.spyOn(IDBObjectStore.prototype, "get")
  try {
    await receive()
    expect(read.mock.contexts.map(store => (store as IDBObjectStore).name)).not.toContain("revisions")
    await writeRow("changed", "other-tab")
    await receive()
    expect(evalSpy.mock.calls.map(args => args[2])).toEqual(["cp-0", "cp-0", "other-tab"])
  } finally { read.mockRestore() }
})

it("Given an empty restore checkpoint, when syncing profiles and attachments, then report no local projection without granting editor access", async () => {
  const { database, workspace } = await openRuntime()
  const tx = database.transaction("revisions", "readwrite")
  const done = transactionDone(tx)
  const revisions = tx.objectStore("revisions")
  const row: StoredWorkspaceRevision = await requestResult(revisions.get(workspace))
  delete row.editorHeads
  revisions.put(row)
  await done
  const { readStoredWorkspaceMirrorAttachments } = await import("../../runtime/workspaceDocumentWorkerClient")
  const { loadWorkspaceEngineDocument } = await import("../../runtime/workspaceEngineCheckpoint")
  await expect(readStoredWorkspaceMirrorAttachments(workspace)).resolves.toBeNull()
  await expect(loadWorkspaceEngineDocument(workspace, "summary")).resolves.toBeNull()
  await expect(loadWorkspaceEngineDocument(workspace)).rejects.toThrow("Workspace access is pending")
})

it("Given an open archive, when the engine fences access or replaces the checkpoint, then reject further history reads", async () => {
  const { openWorkspaceArchiveSource } = await import("../workspaceArchivedEngine")
  const { workspace, profile, writeRow } = await openRuntime()
  evalSpy.mockResolvedValue(JSON.stringify({ historyLineage: [], transferAllowed: true, effects: [] }))
  const app = { getActiveDoc: () => ({ id: workspace, ownerPersonId: profile.identity.personId }),
    getCurrentProfile: () => profile, activeWorkspace: { id: workspace } } as unknown as Parameters<typeof openWorkspaceArchiveSource>[0]
  const source = await openWorkspaceArchiveSource(app, workspace)
  evalSpy.mockClear()
  await expect(source.ensureCurrent()).resolves.toBeUndefined()
  expect(evalSpy).not.toHaveBeenCalled()
  evalSpy.mockResolvedValueOnce(JSON.stringify({ transferAllowed: false, effects: [] }))
  await expect(source.runtime.archiveReadGuard()).rejects.toThrow("Workspace archive access is fenced")
  await writeRow("rev-1", "cp-1")
  await expect(source.ensureCurrent()).rejects.toThrow("Workspace authority changed during archive read")
  source.dispose()
  await expect(source.ensureCurrent()).rejects.toThrow("History read was closed")
})

it("Given a recovery export, when only peer delivery advances, keep the archive open but fence authority or evidence changes", async () => {
  const digest = vi.fn((checkpoint: string) => checkpoint.split(":")[0]!)
  const { runtime, writeRow } = await openRuntime(digest)
  evalSpy.mockResolvedValue(JSON.stringify({ transferAllowed: true, effects: [] }))
  const guard = await runtime.archiveReadGuard()
  await guard()
  expect(digest).not.toHaveBeenCalled()
  await writeRow("rev-1", "cp-0:delivered")
  await expect(guard()).resolves.toBeUndefined()
  await guard()
  expect(digest).toHaveBeenCalledTimes(2)
  await writeRow("rev-2", "cp-0:delivered", "revoked")
  await expect(guard()).rejects.toThrow("Workspace authority changed during archive read")
  await writeRow("rev-3", "cp-1")
  await expect(guard()).rejects.toThrow("Workspace authority changed during archive read")
})
