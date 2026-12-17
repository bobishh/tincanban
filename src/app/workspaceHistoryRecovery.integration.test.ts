import type * as WorkspaceDocumentWorkerClientModule from "../runtime/workspaceDocumentWorkerClient"
import { bootstrapConfirmedIdentityFixture as bootstrapIdentity } from "./identity/identityAuthority.testSupport"
import { readFile } from "node:fs/promises"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { identitySeedFromPrivateKey } from "@meta-uber/mesh-identity"
import { initializeAutomerge } from "../crdt"
import { canonicalizeJson, resetIdentityStorageForTest, sha256Base64Url, signEnvelope, toBase64Url } from "../domain/identity"
import { createWorkspaceDoc } from "../test/boardFixture"
import { createIdentityDeviceRecovery } from "./identity/identityDeviceRecovery"
import { exportHistoryRecoveryArchive, type HistoryRecoveryRecord } from "../recovery/historyRecoveryArchive"
import { createHistoryRecoveryFileWriter } from "../recovery/historyRecoveryFile"
import type { WorkspaceRecoveryRequest } from "../recovery/workspaceRecoveryWorkerOperations"
import { inspectPrivateWorkspaceRecovery, restorePrivateWorkspaceRecovery } from "./workspaceHistoryRecovery"

vi.mock("../runtime/workspaceDocumentWorkerClient", async importOriginal => ({
  ...await importOriginal<typeof WorkspaceDocumentWorkerClientModule>(),
  async verifyWorkspaceRecoveryInWorker(request: WorkspaceRecoveryRequest) {
    const { inspectWorkspaceRecoveryFile } = await import("../recovery/workspaceRecoveryWorkerOperations")
    return inspectWorkspaceRecoveryFile(request)
  },
}))

const encoder = new TextEncoder()
beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})
beforeEach(() => resetIdentityStorageForTest())

async function hash(value: unknown) { return sha256Base64Url(encoder.encode(canonicalizeJson(value))) }
async function* parts(category: string, id: string, bytes: Uint8Array) {
  const size = 256 * 1024, partCount = Math.max(1, Math.ceil(bytes.length / size))
  for (let partIndex = 0; partIndex < partCount; partIndex++) yield {
    kind: "local-evidence-part" as const, category, id, partIndex, partCount,
    data: toBase64Url(bytes.subarray(partIndex * size, (partIndex + 1) * size)),
  }
}

// Each inspection and restore derives the real recovery key, including retries.
it("Given a verified private backup, when activation is interrupted, then retry the same checkpoint and reject replay after a newer edit", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const profile = await bootstrapIdentity("Recovery integration owner")
  const workspaceId = crypto.randomUUID()
  const doc = Automerge.from(createWorkspaceDoc(workspaceId, "Original board", profile.identity.personId, "blank"))
  const raw = Automerge.save(doc)
  const owner = { personId: profile.identity.personId, publicKey: profile.identity.publicKey, certificates: [profile.certificate] }
  const authority = { genesisOwner: owner, currentOwner: owner, genesisEpoch: 1, currentEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
  const signed = await signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "workspace-changes", version: 1,
    workspaceId, hashes: Automerge.getChangesMetaSince(doc, []).map(change => change.hash), personId: owner.personId,
    deviceId: profile.device.deviceId }, profile.device.deviceId)
  const authorization = { version: 1, authority, records: [{ signed, publicKey: owner.publicKey, certificates: owner.certificates,
    ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates }] }
  const snapshotId = await hash(["snapshots", workspaceId])
  const binaryId = await hash([snapshotId, ["bytes"]])
  const snapshotMetadata = { record: { id: workspaceId, workspaceId, title: "Untrusted title", bytes: null,
    heads: ["untrusted"], savedAt: "2026-10-15T00:00:00.000Z" }, binaryFields: [{ path: ["bytes"], id: binaryId, byteLength: raw.length }] }
  async function* evidence() {
    yield* parts("snapshots-metadata", snapshotId, encoder.encode(canonicalizeJson(snapshotMetadata)))
    yield* parts("snapshots-bytes", binaryId, raw)
    yield* parts("workspace-source", "raw", raw)
    yield* parts("workspace-control", "access", encoder.encode(canonicalizeJson({ authorization, authority: null, credential: null })))
  }
  const records: HistoryRecoveryRecord[] = []
  await exportHistoryRecoveryArchive(workspaceId, [], { ensureCurrent: () => {},
    write: async record => { records.push(record) }, download: async () => undefined, evidence: evidence() })
  const identity = await createIdentityDeviceRecovery("better")
  const seed = await identitySeedFromPrivateKey(profile.privateKeys.identityPrivateKey!, profile.identity.personId)
  try {
    const writer = await createHistoryRecoveryFileWriter({ workspaceId, identityRecovery: identity.file, seed })
    for (const record of records) await writer.write(record)
    const backup = await writer.finish()
    const preview = await inspectPrivateWorkspaceRecovery(backup, identity.recoveryKey)
    expect(preview).toEqual({ workspaceId, personId: profile.identity.personId, coverage: "complete", missingCount: 0 })
    const core = { tincanban: { getCurrentProfile: () => profile, activeWorkspace: { id: "other" } } }
    await expect(restorePrivateWorkspaceRecovery(core as never, preview, false)).rejects.toThrow(/personal-root reference/)
    const { readWorkspaceRevisionRecord } = await import("../storageJournal")
    const revision = await readWorkspaceRevisionRecord(workspaceId)
    expect(revision).toBeUndefined()

    const { defaultStorage } = await import("../storage")
    const { createPersonalRoot, registerWorkspaceInRoot } = await import("../domain/personalRoot")
    const { certificateHash } = await import("@meta-uber/mesh-identity")
    const root = createPersonalRoot(profile, await certificateHash(profile.certificate))
    registerWorkspaceInRoot(root, workspaceId, workspaceId, "genesis")
    await defaultStorage.updatePersonalRootForIdentity(profile.identity.personId, () => root)
    const { peerStore } = await import("./peer/peerStore")
    const projectionWrite = vi.spyOn(peerStore, "compareAndSetVerifiedWorkspaceAuthority").mockRejectedValueOnce(new Error("Interrupted after checkpoint"))
    const retriedPreview = await inspectPrivateWorkspaceRecovery(backup, identity.recoveryKey)
    await expect(restorePrivateWorkspaceRecovery(core as never, retriedPreview, false)).rejects.toThrow("Interrupted after checkpoint")
    const restored = await readWorkspaceRevisionRecord(workspaceId)
    expect(restored?.workspaceEngine).toBeDefined()
    expect(restored?.recoveryId).toBeTruthy()
    await expect(defaultStorage.loadWorkspaceDoc(workspaceId)).rejects.toThrow(/pending/i)
    const { readWorkspaceEngineCheckpoint } = await import("../storageJournal")
    await expect(readWorkspaceEngineCheckpoint(workspaceId)).rejects.toThrow(/pending/i)
    expect(await defaultStorage.matchesEditorProjection(workspaceId, restored?.revision)).toBe(false)
    const { persistRuntimeCheckpoint } = await import("../runtime/workspaceCommit")
    const { openWorkspaceJournal } = await import("../storageJournal")
    await expect(persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, restored!.revision,
      { kind: "advance", bytes: restored!.workspaceEngine!.bytes, checkWrite: () => {} }, () => {})).rejects.toThrow(/pending/i)
    await restorePrivateWorkspaceRecovery(core as never, preview, false)
    expect((await readWorkspaceRevisionRecord(workspaceId))?.revision).toBe(restored?.revision)
    expect((await readWorkspaceRevisionRecord(workspaceId))?.recoveryPending).toBe(false)
    const advanced = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, restored!.revision,
      { kind: "advance", bytes: restored!.workspaceEngine!.bytes,
        configuration: JSON.stringify(JSON.parse(restored!.workspaceEngine!.configuration), null, 2), checkWrite: () => {} }, () => {})
    expect(advanced.updated?.recoveryId).toBe(restored?.recoveryId)
    expect(advanced.updated?.recoveryPending).toBe(false)
    const stale = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, restored!.revision,
      { kind: "advance", bytes: restored!.workspaceEngine!.bytes, checkWrite: () => {} }, () => {})
    expect(stale.matched).toBe(false)
    await expect(restorePrivateWorkspaceRecovery(core as never, preview, true)).rejects.toThrow(/changed|conflict/i)
    expect((await readWorkspaceRevisionRecord(workspaceId))?.revision).toBe(advanced.updated?.revision)
    const { stateRuntime } = await import("../stateContext")
    const { openWorkspaceEditor } = await import("../stateEditorOpening")
    stateRuntime.currentProfile = profile
    const opened = await openWorkspaceEditor(workspaceId, defaultStorage)
    expect(opened?.doc.title).toBe("Original board")
    if (opened) Automerge.free(opened.doc)
    projectionWrite.mockRestore()

  } finally {
    seed.fill(0)
    Automerge.free(doc)
  }
}, 60_000)
