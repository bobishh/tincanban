import { hasEntityKind, type TransactionReceipt } from "./domain/model"
import { readFile } from "node:fs/promises"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { initializeAutomerge } from "./crdt"
import { bootstrapIdentity, resetIdentityStorageForTest, type LocalProfile } from "./domain/identity"
import { createPersonalRoot, registerWorkspaceInRoot } from "./domain/personalRoot"
import { createWorkspaceDoc } from "./test/boardFixture"
import { deleteLocal, readLocal } from "./localDb"
import { executeCommand } from "./domain/commands"
import { isItem } from "./domain/model"
import {
  WorkspaceStorage,
  WorkspaceRevisionConflict,
  claimWorkspaceTransaction,
  resolveWorkspaceTransactionClaim,
  type WorkspaceTransactionClaim,
  setStorageFailureHookForTest,
} from "./storage"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { exportWorkspaceBundleV2, readWorkspaceBundleV2 } from "./domain/workspaceBundle"
import * as journal from "./storageJournal"

async function persistSnapshotForTest(storage: WorkspaceStorage, workspaceId: string,
  doc: Automerge.Doc<WorkspaceDocumentV2>, bytes = Automerge.save(doc)) {
  const checkpoint = { configuration: "{}", bytes: Automerge.getHeads(doc).sort().join(","), authorityFingerprint: "storage-fixture" }
  return storage.withWorkspaceTransaction(workspaceId, transaction => transaction.commitWorkspace({ doc, bytes, checkpoint }))
}

async function persistCommandForTest(storage: WorkspaceStorage, workspaceId: string,
  receipt: TransactionReceipt, changeBytes: Uint8Array) {
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const loaded = await transaction.loadWorkspaceDoc()
    if (!loaded) throw new Error("Workspace not found")
    const [next] = Automerge.applyChanges(loaded.doc, [changeBytes])
    try {
      const checkpoint = { configuration: "{}", bytes: Automerge.getHeads(next).sort().join(","), authorityFingerprint: "storage-fixture" }
      await transaction.commitWorkspace({ doc: next, bytes: Automerge.save(next), checkpoint, receipt })
    } finally { Automerge.free(next) }
  })
  return receipt
}

vi.mock("@automerge/automerge/slim", async () => {
  const actual = await vi.importActual<typeof Automerge>("@automerge/automerge/slim")
  return { ...actual, load: vi.fn(actual.load) }
})

beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given a removed local copy, when late replication tries to persist it after storage reload, then retain its removal and reject resurrection", async () => {
  resetIdentityStorageForTest()
  await deleteLocal("tincanban.v1.personal_roots")
  const profile = await bootstrapIdentity()
  const root = createPersonalRoot(profile, "certificate", crypto.randomUUID())
  const id = crypto.randomUUID()
  registerWorkspaceInRoot(root, id, id, "import")
  const storage = new WorkspaceStorage()
  await storage.savePersonalRoot(root)
  const doc = Automerge.from(createWorkspaceDoc(id, "Obsolete", profile.identity.personId, "job-search"))
  try {
    await persistSnapshotForTest(storage, id, doc)
    const policy = await import("./runtime/workspaceEnginePolicy")
    const inspect = vi.spyOn(policy, "evaluateWorkspaceCheckpointInWorker").mockResolvedValue({ checkpoint: "", departure: null })
    try { await storage.removeWorkspaceCopy(id) } finally { inspect.mockRestore() }
    const reopened = new WorkspaceStorage()
    expect((await reopened.loadPersonalRoot())?.workspaces[id]?.forgotten).toBe(true)
    await expect(reopened.loadWorkspaceDoc(id)).resolves.toBeNull()
    await expect(persistSnapshotForTest(reopened, id, doc)).rejects.toThrow("Workspace copy was removed")
    await expect(reopened.loadWorkspaceDoc(id)).resolves.toBeNull()
    // Authority remains writable so a retained departure can answer future peers.
    await expect(reopened.withWorkspaceAuthorityMutation(id, async () => {})).resolves.toBeUndefined()
    await reopened.restoreWorkspaceCopy(id)
    await persistSnapshotForTest(reopened, id, doc)
    const restored = await reopened.loadWorkspaceDoc(id)
    expect(restored?.doc.id).toBe(id)
    if (restored) Automerge.free(restored.doc)
  } finally { Automerge.free(doc) }
})

it("Given a removed workspace with an unsent departure, keep the hidden checkpoint through restart and purge only after ACK", async () => {
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity()
  const root = createPersonalRoot(profile, "certificate", crypto.randomUUID())
  const id = crypto.randomUUID()
  registerWorkspaceInRoot(root, id, id, "import")
  const storage = new WorkspaceStorage()
  await storage.savePersonalRoot(root)
  const doc = Automerge.from(createWorkspaceDoc(id, "Queued", profile.identity.personId, "job-search"))
  const policy = await import("./runtime/workspaceEnginePolicy")
  const inspect = vi.spyOn(policy, "evaluateWorkspaceCheckpointInWorker")
  try {
    await persistSnapshotForTest(storage, id, doc)
    inspect.mockResolvedValue({ checkpoint: "", departure: { state: "pending" } })
    await storage.removeWorkspaceCopy(id)
    const reopened = new WorkspaceStorage()
    expect((await reopened.loadPersonalRoot())?.workspaces[id]?.forgotten).toBe(true)
    expect(await journal.readWorkspaceEngineCheckpoint(id)).toBeDefined()
    await reopened.clearDepartedWorkspaceCopy(id)
    expect(await journal.readWorkspaceEngineCheckpoint(id)).toBeDefined()
    inspect.mockResolvedValue({ checkpoint: "", departure: { state: "completed" } })
    await reopened.clearDepartedWorkspaceCopy(id)
    expect(await journal.readWorkspaceEngineCheckpoint(id)).toBeUndefined()
  } finally { inspect.mockRestore(); Automerge.free(doc) }
})

it("Given another local identity retains the same board, when this identity removes its copy, then preserve the other identity's data", async () => {
  resetIdentityStorageForTest()
  await deleteLocal("tincanban.v1.personal_roots")
  const owner = await bootstrapIdentity()
  const { profile: other } = await (await import("@meta-uber/mesh-identity")).createRecoverableIdentity("better", "Other identity")
  const id = crypto.randomUUID()
  const firstRoot = createPersonalRoot(owner, "first", crypto.randomUUID()), otherRoot = createPersonalRoot(other, "other", crypto.randomUUID())
  registerWorkspaceInRoot(firstRoot, id, id, "import")
  registerWorkspaceInRoot(otherRoot, id, id, "import")
  const storage = new WorkspaceStorage()
  await storage.savePersonalRoot(firstRoot)
  await storage.savePersonalRoot(otherRoot)
  const doc = Automerge.from(createWorkspaceDoc(id, "Shared local data", owner.identity.personId, "job-search"))
  try {
    await persistSnapshotForTest(storage, id, doc)
    const policy = await import("./runtime/workspaceEnginePolicy")
    const inspect = vi.spyOn(policy, "evaluateWorkspaceCheckpointInWorker").mockResolvedValue({ checkpoint: "", departure: null })
    try { await storage.removeWorkspaceCopy(id) } finally { inspect.mockRestore() }
    expect((await storage.loadPersonalRoot(firstRoot.rootId))?.workspaces[id]?.forgotten).toBe(true)
    expect((await storage.loadPersonalRoot(otherRoot.rootId))?.workspaces[id]?.forgotten).toBe(false)
    const retained = await storage.loadWorkspaceDoc(id)
    expect(retained?.doc.id).toBe(id)
    if (retained) Automerge.free(retained.doc)
  } finally { Automerge.free(doc) }
})

describe("personal root map writes", () => {
  beforeEach(async () => {
    resetIdentityStorageForTest()
    await deleteLocal("tincanban.v1.personal_roots")
  })

  it("serializes writes from separate storage instances without dropping another identity root", async () => {
    const firstProfile = await bootstrapIdentity("First identity")
    const firstRoot = createPersonalRoot(firstProfile, "cert-a", "00000000-0000-4000-8000-000000000001")
    resetIdentityStorageForTest()
    const secondProfile = await bootstrapIdentity("Second identity")
    const secondRoot = createPersonalRoot(secondProfile, "cert-b", "00000000-0000-4000-8000-000000000002")
    const firstTab = new WorkspaceStorage()
    const secondTab = new WorkspaceStorage()

    await Promise.all([firstTab.savePersonalRoot(firstRoot), secondTab.savePersonalRoot(secondRoot)])

    await expect(firstTab.loadPersonalRoot("00000000-0000-4000-8000-000000000001")).resolves.toMatchObject({ rootId: "00000000-0000-4000-8000-000000000001" })
    await expect(secondTab.loadPersonalRoot("00000000-0000-4000-8000-000000000002")).resolves.toMatchObject({ rootId: "00000000-0000-4000-8000-000000000002" })
  })

  it("preserves independent field updates made concurrently from separate tabs", async () => {
    const profile = await bootstrapIdentity("Concurrent owner")
    const storageA = new WorkspaceStorage()
    const storageB = new WorkspaceStorage()
    await storageA.savePersonalRoot(createPersonalRoot(profile, "cert", "00000000-0000-4000-8000-000000000003"))

    await Promise.all([
      storageA.updatePersonalRootForIdentity(profile.identity.personId, async root => {
        if (!root) throw new Error("root missing")
        root.displayNamePreset = "Owner label"
        await Promise.resolve()
        return root
      }),
      storageB.updatePersonalRootForIdentity(profile.identity.personId, async root => {
        if (!root) throw new Error("root missing")
        root.pendingKeeperWithdrawals = { pairing: { pairingId: "pairing", operationId: "operation", pairing: {} } }
        await Promise.resolve()
        return root
      }),
    ])

    await expect(storageA.loadPersonalRoot("00000000-0000-4000-8000-000000000003")).resolves.toMatchObject({
      displayNamePreset: "Owner label",
      pendingKeeperWithdrawals: { pairing: { operationId: "operation" } },
    })
  })

  it("keeps deletion visible to stale storage instances and never recreates a missing root", async () => {
    const profile = await bootstrapIdentity("Deleted owner")
    const staleTab = new WorkspaceStorage()
    const currentTab = new WorkspaceStorage()
    await currentTab.savePersonalRoot(createPersonalRoot(profile, "cert", "00000000-0000-4000-8000-000000000004"))
    await staleTab.loadPersonalRoot("00000000-0000-4000-8000-000000000004")

    await currentTab.updatePersonalRootForIdentity(profile.identity.personId, () => null)
    const staleUpdate = await staleTab.updatePersonalRootForIdentity(profile.identity.personId, root => root)

    expect(staleUpdate).toBeNull()
    await expect(staleTab.loadPersonalRoot("00000000-0000-4000-8000-000000000004")).resolves.toBeNull()
  })

  it("does not persist a root when its mutation rejects", async () => {
    const profile = await bootstrapIdentity("Rejected mutation owner")
    const storage = new WorkspaceStorage()
    await storage.savePersonalRoot(createPersonalRoot(profile, "cert", "00000000-0000-4000-8000-000000000005"))
    const before = await readLocal("tincanban.v1.personal_roots")

    await expect(storage.updatePersonalRootForIdentity(profile.identity.personId, root => {
      if (!root) throw new Error("root missing")
      root.displayNamePreset = "Uncommitted"
      throw new Error("mutation rejected")
    })).rejects.toThrow("mutation rejected")

    expect(await readLocal("tincanban.v1.personal_roots")).toBe(before)
  })
})

describe("Workspace catalog across browser tabs", () => {
  const tab = () => new WorkspaceStorage(new Map())

  async function saveCatalogWorkspace(storage: WorkspaceStorage, id: string, title: string, archivedAt: string | null = null) {
    const loaded = await storage.loadWorkspaceDoc(id)
    const base = loaded?.doc ?? Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc(id, title, "owner", "blank"))
    const doc = Automerge.change(Automerge.clone(base), draft => { draft.title = title; draft.archivedAt = archivedAt })
    try { await persistSnapshotForTest(storage, id, doc) }
    finally { Automerge.free(doc); Automerge.free(base) }
  }

  it("keeps a received workspace when a stale tab saves another workspace", async () => {
    const existingId = crypto.randomUUID()
    const newId = crypto.randomUUID()
    const old = tab()
    await saveCatalogWorkspace(old, existingId, "Existing")
    const receiving = tab()
    await receiving.listWorkspaces()
    await saveCatalogWorkspace(receiving, newId, "Twang issues")
    await saveCatalogWorkspace(old, existingId, "Edited")
    expect((await tab().listWorkspaces()).map(w => w.id)).toEqual(expect.arrayContaining([existingId, newId]))
  })

  it("reads available and archived entries from one catalog snapshot", async () => {
    const id = crypto.randomUUID()
    const storage = tab()
    await saveCatalogWorkspace(storage, id, "Available")
    await saveCatalogWorkspace(storage, `${id}-archived`, "Archived", new Date().toISOString())
    const readRecords = vi.spyOn(journal, "listCommittedWorkspaces")

    const catalog = await storage.listWorkspaceCatalog()

    expect(readRecords).toHaveBeenCalledOnce()
    expect(catalog.available.map(workspace => workspace.id)).toContain(id)
    expect(catalog.archived.map(workspace => workspace.id)).toContain(`${id}-archived`)
  })

  it("does not resurrect a archived workspace from a stale tab", async () => {
    const id = crypto.randomUUID()
    const stale = tab()
    const doc = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc(id, "Gone", "owner", "blank"))
    await persistSnapshotForTest(stale, id, doc)
    const archived = Automerge.change(doc, draft => { draft.archivedAt = new Date().toISOString() })
    expect(doc.archivedAt).toBeNull()
    await persistSnapshotForTest(tab(), id, archived)
    expect((await stale.listWorkspaces()).some(workspace => workspace.id === id)).toBe(false)
    await expect(persistSnapshotForTest(stale, id, doc)).rejects.toThrow(/archived/i)
    const loaded = (await tab().loadWorkspaceDoc(id))!.doc
    const restored = Automerge.change(Automerge.clone(loaded), draft => { draft.archivedAt = null })
    await persistSnapshotForTest(tab(), id, restored)
    expect((await tab().listWorkspaces()).some(workspace => workspace.id === id)).toBe(true)
  })
})

describe("Document & Change-hash persistence (Requirement 1.7)", () => {
  let profile: LocalProfile
  let storage: WorkspaceStorage

  beforeEach(async () => {
    resetIdentityStorageForTest()
    setStorageFailureHookForTest(false)
    profile = await bootstrapIdentity("Storage User")
    storage = new WorkspaceStorage()
  })

  it("Given a workspace transaction claim, When forged, foreign, reused, or closed, Then it cannot authorize a final write", async () => {
    const workspaceId = crypto.randomUUID()
    let closedClaim!: WorkspaceTransactionClaim
    await storage.withWorkspaceTransaction(workspaceId, async transaction => {
      const forged = { ...transaction }
      expect(() => claimWorkspaceTransaction(forged, workspaceId)).toThrow(WorkspaceRevisionConflict)
      expect(() => claimWorkspaceTransaction(transaction, `${workspaceId}-foreign`)).toThrow(WorkspaceRevisionConflict)

      const capturedRevision = transaction.capturedRevision
      const claim = claimWorkspaceTransaction(transaction, workspaceId)
      closedClaim = claim
      const resolved = resolveWorkspaceTransactionClaim(claim, workspaceId)
      expect(resolved.revision).toBe(capturedRevision)
      expect(() => resolved.ensureCurrent()).not.toThrow()
      expect(() => resolveWorkspaceTransactionClaim(claim, `${workspaceId}-foreign`)).toThrow(WorkspaceRevisionConflict)
      expect(() => claimWorkspaceTransaction(transaction, workspaceId)).toThrow(WorkspaceRevisionConflict)
    })
    expect(() => resolveWorkspaceTransactionClaim(closedClaim, workspaceId).ensureCurrent()).toThrow(WorkspaceRevisionConflict)
  })

  it("Given a cross-database authority mutation, When its write fails, Then the admission revision was invalidated first", async () => {
    const doc = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc(crypto.randomUUID(), "Authority ordering", profile.identity.personId, "blank"))
    try {
      await persistSnapshotForTest(storage, doc.id, doc)
      const before = await storage.readWorkspaceRevision(doc.id)
      await expect(storage.withWorkspaceAuthorityMutation(doc.id, async context => {
        await context.write(async () => {
          expect(await storage.readWorkspaceRevision(doc.id)).not.toBe(before)
          throw new Error("authority database write failed")
        })
      })).rejects.toThrow("authority database write failed")
      expect(await storage.readWorkspaceRevision(doc.id)).not.toBe(before)
    } finally { Automerge.free(doc) }
  })

  it("Given a committed snapshot, When another instance reads the catalog, Then metadata comes only from the atomic journal", async () => {
    const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Atomic catalog", profile.identity.personId, "blank"))
    try {
      await expect(persistSnapshotForTest(storage, doc.id, doc)).resolves.toBe(true)
      expect((await new WorkspaceStorage().listWorkspaces()).find(record => record.id === doc.id)?.title).toBe(doc.title)
    } finally { Automerge.free(doc) }
  })

  it("loads stored documents without creating unsigned CRDT changes", async () => {
    const raw = createWorkspaceDoc(crypto.randomUUID(), "Legacy", profile.identity.personId, "blank")
    const doc = Automerge.from<WorkspaceDocumentV2>(raw)
    const column = Object.values(doc.entities).find(e => hasEntityKind(e, "column"))!
    const result = await executeCommand(doc, { kind: "createItem", parentId: column.id, title: "Legacy" }, profile)
    if (!result.ok) throw new Error(result.error.message)
    const heads = Automerge.getHeads(doc)
    await persistSnapshotForTest(storage, doc.id, doc)
    expect((await storage.loadWorkspaceDoc(doc.id))!.heads).toEqual(heads)
  })

  it("selects the current identity root after enrollment instead of the first stored root", async () => {
    await storage.savePersonalRoot(createPersonalRoot(profile, "old-cert", "00000000-0000-4000-8000-000000000001"))
    resetIdentityStorageForTest()
    const enrolled = await bootstrapIdentity("Enrolled identity")
    await storage.savePersonalRoot(createPersonalRoot(enrolled, "new-cert", "00000000-0000-4000-8000-000000000002"))
    expect((await storage.loadPersonalRoot())?.rootId).toBe("00000000-0000-4000-8000-000000000002")
    expect((await storage.loadPersonalRoot("00000000-0000-4000-8000-000000000001"))?.identity.personId).toBe(profile.identity.personId)
  })

  it("aborts commit cleanly when storage failure hook is active", async () => {
    const rawWs = createWorkspaceDoc("ws_fail", "Fail Test", profile.identity.personId, "blank")
    const doc = Automerge.from<WorkspaceDocumentV2>(rawWs)
    await persistSnapshotForTest(storage, "ws_fail", doc)

    const col = Object.values(doc.entities).find((e) => hasEntityKind(e, "column") && e.title === "To do")!
    const res = await executeCommand(doc, { kind: "createItem", parentId: col.id, title: "Failed Item" }, profile)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const changeBytes = Automerge.getLastLocalChange(res.value.newDoc)!

    // Activate failure hook
    setStorageFailureHookForTest(true)

    await expect(
      persistCommandForTest(storage, "ws_fail", res.value.receipt, changeBytes)
    ).rejects.toThrow(/Storage failure/i)

    // Verify nothing uncommitted was saved
    setStorageFailureHookForTest(false)
    const storedReceipt = await storage.getReceipt("ws_fail", res.value.receipt.transactionId)
    expect(storedReceipt).toBeNull()

    const reloaded = await storage.loadWorkspaceDoc("ws_fail")
    const item = Object.values(reloaded!.doc.entities).find(isItem)
    expect(item).toBeUndefined()
  })

  it("handles stale-tab concurrent saves without overwriting unseen writes", async () => {
    const rawWs = createWorkspaceDoc("ws_stale", "Stale Test", profile.identity.personId, "blank")
    const doc = Automerge.from<WorkspaceDocumentV2>(rawWs)
    await persistSnapshotForTest(storage, "ws_stale", doc)

    const todoCol = Object.values(doc.entities).find((e) => hasEntityKind(e, "column") && e.title === "To do")!

    // Tab 1 creates Item 1
    const actor1 = "11111111111111111111111111111111"
    const docTab1 = Automerge.clone(doc, { actor: actor1 })
    const res1 = await executeCommand(docTab1, { kind: "createItem", parentId: todoCol.id, title: "Tab 1 Item" }, profile, actor1)
    expect(res1.ok).toBe(true)
    if (!res1.ok) return
    await persistCommandForTest(storage, "ws_stale", res1.value.receipt, Automerge.getLastLocalChange(res1.value.newDoc)!)

    // Tab 2 (has not loaded Tab 1's change yet) creates Item 2 from original doc
    const actor2 = "22222222222222222222222222222222"
    const docTab2 = Automerge.clone(doc, { actor: actor2 })
    const res2 = await executeCommand(docTab2, { kind: "createItem", parentId: todoCol.id, title: "Tab 2 Item" }, profile, actor2)
    expect(res2.ok).toBe(true)
    if (!res2.ok) return
    await persistCommandForTest(storage, "ws_stale", res2.value.receipt, Automerge.getLastLocalChange(res2.value.newDoc)!)

    // Reopening workspace must union both Tab 1 and Tab 2 changes!
    const reloaded = await storage.loadWorkspaceDoc("ws_stale")
    expect(reloaded).toBeDefined()
    const items = Object.values(reloaded!.doc.entities).filter(isItem)
    expect(items).toHaveLength(2)
    const titles = items.map((t) => t.title)
    expect(titles).toContain("Tab 1 Item")
    expect(titles).toContain("Tab 2 Item")
  })

  it("persists and reloads personal root document", async () => {
    const root = {
      kind: "personal-root" as const,
      formatVersion: 1 as const,
      rootId: "root_1",
      identity: profile.identity,
      devices: {
        [profile.device.deviceId]: {
          deviceId: profile.device.deviceId,
          publicKey: profile.device.publicKey,
          displayName: profile.device.displayName,
          certificateHash: "cert_hash_1",
          addedAt: new Date().toISOString(),
        },
      },
      workspaces: {
        ws_test: {
          workspaceId: "ws_test",
          documentId: "doc_test",
          grantHash: "grant_1",
          forgotten: false,
        },
      },
    }

    await storage.savePersonalRoot(root)
    const loaded = await storage.loadPersonalRoot("root_1")
    expect(loaded).toBeDefined()
    expect(loaded?.rootId).toBe("root_1")
    expect(loaded?.workspaces["ws_test"].documentId).toBe("doc_test")
  })

  it("exports the current bundle without private keys, personal root, or invitation secrets", async () => {
    const rawWs = createWorkspaceDoc("ws_export", "Export Test", profile.identity.personId, "blank")
    const doc = Automerge.from<WorkspaceDocumentV2>(rawWs)

    const col = Object.values(doc.entities).find((e) => hasEntityKind(e, "column") && e.title === "To do")!
    const res = await executeCommand(doc, { kind: "createItem", parentId: col.id, title: "Exported Item" }, profile)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    await storage.savePersonalRoot({
      kind: "personal-root",
      formatVersion: 1,
      rootId: "root_secret",
      identity: profile.identity,
      devices: {},
      workspaces: {},
    })

    const bundleBytes = await exportWorkspaceBundleV2(res.value.newDoc)
    const result = await readWorkspaceBundleV2(bundleBytes)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const unzipped = result.value

    expect(unzipped.manifest.version).toBe(2)
    expect(unzipped.manifest.workspaceId).toBe("ws_export")

    const strRepr = JSON.stringify(unzipped)
    expect(strRepr).not.toContain("privateKey")
    expect(strRepr).not.toContain("privateKeys")
    expect(strRepr).not.toContain("root_secret")
    expect(strRepr).not.toContain("personal-root")
    expect(strRepr).not.toContain("invitationSecret")
  })

  it("persists changes, proofs, receipts, and personal root across fresh storage instances (simulated reload)", async () => {
    const rawWs = createWorkspaceDoc("ws_reload", "Reload Test", profile.identity.personId, "blank")
    const doc = Automerge.from<WorkspaceDocumentV2>(rawWs)
    const initialBytes = Automerge.save(doc)

    await persistSnapshotForTest(storage, "ws_reload", doc, initialBytes)

    const col = Object.values(doc.entities).find((e) => hasEntityKind(e, "column") && e.title === "To do")!
    const res = await executeCommand(doc, { kind: "createItem", parentId: col.id, title: "Persisted Item" }, profile)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const changeBytes = Automerge.getLastLocalChange(res.value.newDoc)!
    await persistCommandForTest(storage, "ws_reload", res.value.receipt, changeBytes)

    await storage.savePersonalRoot({
      kind: "personal-root",
      formatVersion: 1,
      rootId: "root_reload",
      identity: profile.identity,
      devices: {},
      workspaces: {},
    })

    // Simulate page reload with an empty personal-root cache
    const freshStorage = new WorkspaceStorage(new Map())

    // Reload retains the admitted projection and its transaction receipt.
    const reloaded = await freshStorage.loadWorkspaceDoc("ws_reload")
    expect(Object.values(reloaded!.doc.entities).some(entity => isItem(entity) && entity.title === "Persisted Item")).toBe(true)
    Automerge.free(reloaded!.doc)

    const receipt = await freshStorage.getReceipt("ws_reload", res.value.receipt.transactionId)
    expect(receipt).toBeDefined()

    const root = await freshStorage.loadPersonalRoot("root_reload")
    expect(root).toBeDefined()
    expect(root?.rootId).toBe("root_reload")

    const loadedDoc = await freshStorage.loadWorkspaceDoc("ws_reload")
    expect(loadedDoc).toBeDefined()
    const items = Object.values(loadedDoc!.doc.entities).filter(isItem)
    expect(items).toHaveLength(1)
    expect(items[0].title).toBe("Persisted Item")
  })
})
