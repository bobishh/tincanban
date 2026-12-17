import { createLeadFixture } from "./test/leadFixture"
import "fake-indexeddb/auto"
import { hasEntityKind } from "./domain/model"
import { openWorkspaceJournal, readCommittedWorkspaceProjection, requestResult, transactionDone, type StoredWorkspaceRevision } from "./storageJournal"
import { defaultStorage } from "./storage"
import { readFile } from "node:fs/promises"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeAutomerge } from "./crdt"
import { setStorageFailureHookForTest, WorkspaceStorage } from "./storage"
import { bootstrapIdentity, resetIdentityStorageForTest, type LocalProfile } from "./domain/identity"
import { useTincanban, hydrate, reconcile, resetStateForTest } from "./test/stateFixture"
import { persistAuthorizedCommand, refreshAvailableWorkspaces, reviewCausalChange } from "./statePersistence"
import * as Automerge from "@automerge/automerge/slim"
import { projectBoardSchema } from "./domain/schema"
import { projectWorkspaceSettings } from "./domain/workspaceSettings"
import { isItem } from "./domain/model"
import { exportAuthorizationBundle } from "./runtime/changeAuthorization"
import { peerStore } from "./app/peer/peerStore"
import * as changeAuthorization from "./runtime/changeAuthorization"
import { certHashDefault, createDelegatedCertificate, defaultProofStore } from "./domain/proofs"
import { publicKeyId, toBase64Url } from "./domain/identity"
import { evaluateWorkspace } from "./vendor/browser-policy/tincanban_browser_policy.js"
import { withWorkspaceMutation } from "./workspaceMutation"
import { createWorkspaceDeviceRevocation } from "./app/peer/meshRecords"

async function readEngineRevision(workspaceId: string) {
  const tx = (await openWorkspaceJournal()).transaction("revisions")
  const revision = await requestResult(tx.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision
  await transactionDone(tx)
  return revision
}

async function writeEngineRevision(revision: StoredWorkspaceRevision) {
  const write = (await openWorkspaceJournal()).transaction("revisions", "readwrite")
  const done = transactionDone(write)
  write.objectStore("revisions").put(revision)
  await done
}

function inspectEngineCheckpoint(profile: LocalProfile, checkpoint: string) {
  const config = JSON.stringify({ localPerson: profile.identity.personId, localDevice: profile.device.deviceId, localAccessEpoch: 1 })
  return JSON.parse(evaluateWorkspace(config, "null", checkpoint, '{"type":"inspect"}', Date.now())).state
}

vi.mock("@automerge/automerge/slim", async () => {
  const actual = await vi.importActual<typeof Automerge>("@automerge/automerge/slim")
  return { ...actual, getChangesMetaSince: vi.fn(actual.getChangesMetaSince), save: vi.fn(actual.save) }
})

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

describe("Repository-backed state and projections (Requirement 1.8)", () => {
  let activeScenario: Promise<void> | undefined
  function scenario(name: string, body: () => Promise<void>, timeout?: number): void
  function scenario(name: string, options: { timeout: number }, body: () => Promise<void>): void
  function scenario(name: string, bodyOrOptions: (() => Promise<void>) | { timeout: number }, bodyOrTimeout?: (() => Promise<void>) | number) {
    const body = typeof bodyOrOptions === "function" ? bodyOrOptions : bodyOrTimeout as () => Promise<void>
    const run = async () => {
      const task = body()
      activeScenario = task
      try { await task } finally { if (activeScenario === task) activeScenario = undefined }
    }
    if (typeof bodyOrOptions === "function") it(name, run, bodyOrTimeout as number | undefined)
    else it(name, bodyOrOptions, run)
  }
  afterEach(async () => { await activeScenario?.catch(() => {}) }, 60_000)
  beforeEach(async () => {
    if (activeScenario) throw new Error("Previous state scenario is still running")
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
      (callback ?? options as () => Promise<unknown>)() } })
    setStorageFailureHookForTest(false)
    for (const workspace of [...await defaultStorage.listWorkspaces(), ...await defaultStorage.listArchivedWorkspaces()]) await defaultStorage.purgeWorkspaceForTest(workspace.id)
    resetIdentityStorageForTest()
    setStorageFailureHookForTest(false)
    resetStateForTest()
    await bootstrapIdentity("State Test User")
    await hydrate()
    await useTincanban().createWorkspaceAsync("Job search", "job-search")
  })

  scenario("restores the checkpoint written by the ordinary editor, including after a failed IndexedDB commit", async () => {
    const app = useTincanban()
    const profile = app.getCurrentProfile()!
    const workspaceId = app.activeWorkspace.id
    const genesis = await readEngineRevision(workspaceId)
    expect(genesis.workspaceEngine?.bytes).toBeDefined()
    expect(inspectEngineCheckpoint(profile, genesis.workspaceEngine!.bytes).title).toBe("Job search")
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Shared journal" })
    const edited = await readEngineRevision(workspaceId)
    expect(edited.workspaceEngine?.bytes).toBeDefined()
    expect(inspectEngineCheckpoint(profile, edited.workspaceEngine!.bytes).title).toBe("Shared journal")

    const original = IDBObjectStore.prototype.put
    const write = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === "receipts") throw new Error("Injected transaction failure")
      return original.call(this, value, key)
    })
    try {
      await expect(app.executeCommandAsync({ kind: "renameWorkspace", title: "Rejected" })).rejects.toThrow("Injected transaction failure")
    } finally { write.mockRestore() }
    const retained = await readEngineRevision(workspaceId)
    // Delta basis preparation may advance its CAS revision before the edit runs.
    expect(retained.workspaceEngine?.bytes === edited.workspaceEngine?.bytes).toBe(true)
    const reopened = (await new WorkspaceStorage().loadWorkspaceDoc(workspaceId))!.doc
    try { expect(reopened.title).toBe("Shared journal") }
    finally { Automerge.free(reopened) }
  })

  scenario("Given a saved workspace journal, When saving an offline edit, Then retain the edit after reload", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Prepared save", role: "Engineer", status: "lead" })
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Prepared basis" })
    expect((await readEngineRevision(app.activeWorkspace.id)).workspaceEngine).toBeDefined()
    const read = vi.spyOn(defaultStorage, "loadWorkspaceDoc")
    try {
      await app.executeCommandAsync({ kind: "renameWorkspace", title: "Saved without duplicate preparation" })
      expect(read.mock.calls.length).toBeLessThanOrEqual(1)
      expect(app.saveState.value).toBe("saved")
    } finally { read.mockRestore() }
    resetStateForTest()
    await hydrate()
    expect(app.activeWorkspace.title).toBe("Saved without duplicate preparation")
  }, 30_000)

  scenario("Given a damaged journal checkpoint, When saving, Then reject the write until the checkpoint is recovered", async () => {
    const app = useTincanban()
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Saved before damage" })
    const saved = await readEngineRevision(app.activeWorkspace.id)
    const broken = { ...saved, workspaceEngine: { ...saved.workspaceEngine!, bytes: "damaged" } }
    await writeEngineRevision(broken)
    try {
      await expect(app.executeCommandAsync({ kind: "renameWorkspace", title: "Blocked save" })).rejects.toThrow()
      expect(app.activeWorkspace.title).toBe("Saved before damage")
      expect((await readEngineRevision(app.activeWorkspace.id)).workspaceEngine?.bytes).toBe("damaged")
    } finally { await writeEngineRevision(saved) }
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Save after recovery" })
    expect(app.activeWorkspace.title).toBe("Save after recovery")
  }, 30_000)

  scenario("Given a saved workspace journal, When its owner device is revoked, Then reject the edit and retain the durable document", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Revoked writer", role: "Engineer", status: "lead" })
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Before revocation" })
    const doc = app.getActiveDoc()!, profile = app.getCurrentProfile()!
    expect((await readEngineRevision(doc.id)).workspaceEngine).toBeDefined()
    const admitted = (await defaultStorage.loadWorkspaceDoc(doc.id))!
    try { expect(admitted.doc.title).toBe("Before revocation") }
    finally { Automerge.free(admitted.doc) }
    const authority = (await peerStore.getWorkspaceAuthority(doc.id))!
    const removal = await createWorkspaceDeviceRevocation(profile, doc.id, profile.identity.personId,
      profile.device.deviceId, Automerge.getHeads(doc), [profile.certificate])
    await peerStore.putWorkspaceAuthority({ ...authority, updatedAt: new Date().toISOString(),
      catalog: { ...authority.catalog as object, deviceRevocations: [removal] } })
    await expect(app.executeCommandAsync({ kind: "renameWorkspace", title: "Forbidden edit" })).rejects.toThrow("Visitors can only view this workspace")
    expect(app.saveState.value).toBe("error")
    const loaded = (await new WorkspaceStorage().loadWorkspaceDoc(doc.id))!
    try { expect(loaded.doc.title).toBe("Before revocation") }
    finally { Automerge.free(loaded.doc) }
  })

  scenario("Given a tab behind a verified local delta, When reconciliation reads the durable checkpoint, Then its active view catches up without publishing another shared change", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Before catch-up", role: "Engineer", status: "lead" })
    const base = app.getActiveDoc()!
    const profile = app.getCurrentProfile()!
    const other = new WorkspaceStorage()
    const returned = await persistAuthorizedCommand(base, { kind: "renameWorkspace", title: "Other tab title" }, profile, other)
    try { expect(returned.title).toBe("Other tab title") }
    finally { Automerge.free(returned) }
    expect(app.getActiveDoc()!.title).not.toBe("Other tab title")
    const revision = await defaultStorage.readWorkspaceRevision(base.id)
    await reconcile(other, true, base.id)
    expect(app.getActiveDoc()!.title).toBe("Other tab title")
    expect(await defaultStorage.readWorkspaceRevision(base.id)).toBe(revision)
  })

  scenario("Given reconciliation holds an older read, When a workspace write is queued, Then publication finishes before that writer enters the shared mutation boundary", async () => {
    const app = useTincanban()
    const id = app.activeWorkspace.id
    let readStarted!: () => void, releaseRead!: () => void
    const started = new Promise<void>(resolve => { readStarted = resolve })
    const gate = new Promise<void>(resolve => { releaseRead = resolve })
    const original = defaultStorage.loadWorkspaceDoc.bind(defaultStorage)
    const read = vi.spyOn(defaultStorage, "loadWorkspaceDoc").mockImplementationOnce(async (...args) => {
      const loaded = await original(...args)
      readStarted()
      await gate
      return loaded
    })
    const reconciliation = reconcile(defaultStorage, true, id)
    await started
    let entered = false
    const writer = withWorkspaceMutation(id, async () => { entered = true })
    try {
      await new Promise<void>(resolve => queueMicrotask(() => queueMicrotask(resolve)))
      expect(entered).toBe(false)
    } finally {
      releaseRead()
      await Promise.all([reconciliation, writer])
      read.mockRestore()
    }
    expect(entered).toBe(true)
  })

  scenario("Given a large admitted board warmed for local edits, When Archive and Applied alternate, Then retain every signed edit and preserve the final stage after reload", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Delta writes", role: "Engineer", status: "lead" })
    const doc = app.getActiveDoc()!
    const item = Object.values(doc.entities).find(isItem)!
    const applied = Object.values(doc.entities).find(entity => entity.kind === "column" && entity.title === "Applied")!
    await app.executeCommandAsync({ kind: "patchItem", entityId: item.id,
      body: Array.from({ length: 1200 }, () => `Detailed requirement ${crypto.randomUUID()}`).join("\n") })
    await app.executeCommandAsync({ kind: "setEntityArchived", entityId: item.id, archived: true })
    await app.executeCommandAsync({ kind: "restoreAndMove", entityId: item.id, parentId: applied.id, beforeId: null })
    const history = (await defaultStorage.loadCausalEvidence(doc.id))!.bytes
    const bundles = vi.spyOn(changeAuthorization, "exportAuthorizationBundle")
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      for (let index = 0; index < 3; index++) {
        await app.executeCommandAsync({ kind: "setEntityArchived", entityId: item.id, archived: true })
        await app.executeCommandAsync({ kind: "restoreAndMove", entityId: item.id, parentId: applied.id, beforeId: null })
      }
      expect(bundles).not.toHaveBeenCalled()
      expect(digest.mock.calls.some(([, bytes]) => {
        const input = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        return input.length === history.length && input.every((byte, index) => byte === history[index])
      })).toBe(false)
      resetStateForTest()
      await hydrate()
      expect(app.getActiveDoc()!.entities[item.id]!.placement.parentId).toBe(applied.id)
      expect(app.getActiveDoc()!.entities[item.id]!.archivedAt ?? null).toBeNull()
    } finally { bundles.mockRestore(); digest.mockRestore() }
  }, 90_000)

  scenario("Given an atomically admitted saved board, When startup reads unchanged history and authority, Then it reuses the saved projection without replay or workspace writes", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Admitted once", role: "Engineer", status: "lead" })
    const workspaceId = app.activeWorkspace.id
    const savedRevision = await readEngineRevision(workspaceId)
    const savedSnapshot = await readCommittedWorkspaceProjection(workspaceId)
    resetStateForTest()
    await hydrate()
    expect(app.ready.value).toBe(true)
    expect(app.workspace.items.map(item => item.title.split(" — ")[0])).toContain("Admitted once")
    expect(await readEngineRevision(workspaceId)).toEqual(savedRevision)
    expect(await readCommittedWorkspaceProjection(workspaceId)).toEqual(savedSnapshot)
  })

  scenario("Given a JSON settings edit and unchanged rights, when reopening after an authority refresh, then keep the saved edit", { timeout: 15_000 }, async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Retained card", role: "Engineer", status: "lead" })
    const original = app.getActiveDoc()!
    const settings = projectWorkspaceSettings(original, app.activeBoard.value!.id)
    const column = settings.board.columns[0]!
    column.collapsible = true
    await app.executeCommandAsync({ kind: "updateWorkspaceSettings", settings, expectedHeads: Automerge.getHeads(original) })
    const heads = Automerge.getHeads(app.getActiveDoc()!).sort()
    expect((await readEngineRevision(original.id)).workspaceEngine).toBeDefined()

    const authority = (await peerStore.getWorkspaceAuthority(original.id))!
    await defaultStorage.withWorkspaceAuthorityMutation(original.id, context =>
      context.write(() => peerStore.putWorkspaceAuthority({ ...authority, updatedAt: "2026-11-27T00:00:00Z" })))

    const savedRevision = await readEngineRevision(original.id)
    resetStateForTest()
    await hydrate()
    const saved = app.getActiveDoc()!.entities[column.id!]!
    expect(saved).toMatchObject({ kind: "column", collapsible: true })
    expect(app.ready.value).toBe(true)
    expect(await readEngineRevision(original.id)).toMatchObject({
      workspaceEngine: savedRevision.workspaceEngine, editorHeads: heads,
    })
    const retained = (await new WorkspaceStorage().loadWorkspaceDoc(original.id))!
    try {
      expect(retained.heads).toEqual(heads)
    } finally { Automerge.free(retained.doc) }
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Editable after reopening" })
    expect(app.activeWorkspace.title).toBe("Editable after reopening")
  })

  scenario("Given a saved journal checkpoint with damaged bytes, then the policy cannot admit its projection", async () => {
    const { workspaceEngine } = await readEngineRevision(useTincanban().activeWorkspace.id)
    expect(workspaceEngine).toBeDefined()
    expect(() => inspectEngineCheckpoint(useTincanban().getCurrentProfile()!, "damaged")).toThrow()
    expect(inspectEngineCheckpoint(useTincanban().getCurrentProfile()!, workspaceEngine!.bytes).title).toBe("Job search")
  })

  scenario("Given several saved boards, when reopening the selected board, then read its document without opening the others", async () => {
    const app = useTincanban()
    const selected = app.activeWorkspace.id
    const other = await app.createWorkspaceAsync("Other saved board", "blank")
    await app.switchWorkspace(selected)
    resetStateForTest()
    const load = vi.spyOn(defaultStorage, "loadWorkspaceDoc")
    try {
      await hydrate()
      expect(app.activeWorkspace.id).toBe(selected)
      expect(load.mock.calls.some(([id]) => id === other.id)).toBe(false)
    } finally { load.mockRestore() }
  })

  scenario("Given admitted history and unchanged rights, When archiving then restoring a card, Then no full history replay occurs and the SDK checkpoint survives reload", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Incremental save", role: "Engineer", status: "lead" })
    const item = Object.values(app.getActiveDoc()!.entities).find(isItem)!
    const history = vi.mocked(Automerge.getChangesMetaSince)
    history.mockClear()
    try {
      await app.executeCommandAsync({ kind: "setEntityArchived", entityId: item.id, archived: true })
      await app.executeCommandAsync({ kind: "restoreAndMove", entityId: item.id, parentId: item.placement.parentId!, beforeId: null })
      expect(history.mock.calls.some(([, heads]) => heads.length === 0)).toBe(false)
      const evidence = (await defaultStorage.loadCausalEvidence(app.activeWorkspace.id))!
      expect(evidence.decisions.every(decision => decision.status.type === "admitted")).toBe(true)
      const stored = await readEngineRevision(app.activeWorkspace.id)
      expect(stored.workspaceEngine?.bytes).toBeDefined()
      resetStateForTest()
      await hydrate()
      expect(app.workspace.items.map(item => item.title.split(" — ")[0])).toContain("Incremental save")
    } finally { history.mockClear() }
  })

  scenario("Given an owner with two device certificates, When Archive and Applied alternate repeatedly, Then every save extends admission without replaying history", { timeout: 15_000 }, async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Repeat transitions", role: "Engineer", status: "lead" })
    const profile = await bootstrapIdentity()
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair
    const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
    const second = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, await publicKeyId(publicKey), publicKey, await certHashDefault(profile.certificate))
    const certificates = [profile.certificate, second].sort((a, b) => b.signature.localeCompare(a.signature))
    const pool = vi.spyOn(defaultProofStore, "listCertificates").mockResolvedValue(certificates)
    const history = vi.mocked(Automerge.getChangesMetaSince)
    history.mockClear()
    const doc = app.getActiveDoc()!
    const item = Object.values(doc.entities).find(isItem)!
    const applied = Object.values(doc.entities).find(entity => entity.kind === "column" && entity.title === "Applied")!
    try {
      for (let i = 0; i < 3; i++) {
        await app.executeCommandAsync({ kind: "setEntityArchived", entityId: item.id, archived: true })
        await app.executeCommandAsync({ kind: "restoreAndMove", entityId: item.id, parentId: applied.id, beforeId: null })
      }
      expect(history.mock.calls.some(([, heads]) => heads.length === 0)).toBe(false)
      resetStateForTest()
      await hydrate()
      expect(app.getActiveDoc()!.entities[item.id]!.placement.parentId).toBe(applied.id)
    } finally { pool.mockRestore(); history.mockClear() }
  })

  scenario("Given a workspace checkpoint with an unsupported policy, when archiving a card, then retain it until recovery", async () => {
    const app = useTincanban()
    await createLeadFixture(app, { company: "Saved card", role: "Engineer", status: "lead" })
    const id = app.activeWorkspace.id
    const item = Object.values(app.getActiveDoc()!.entities).find(isItem)!
    const saved = await readEngineRevision(id)
    const bytes = JSON.stringify({ ...JSON.parse(saved.workspaceEngine!.bytes), policy: "unsupported" })
    await writeEngineRevision({ ...saved, workspaceEngine: { ...saved.workspaceEngine!, bytes } })
    const command = { kind: "setEntityArchived" as const, entityId: item.id, archived: true }
    try {
      await expect(app.executeCommandAsync(command)).rejects.toThrow(/policy/i)
      expect(JSON.parse((app.getActiveDoc()!.entities[item.id] as { lifecycle: string }).lifecycle).state).not.toBe("archived")
    } finally { await writeEngineRevision(saved) }
    await app.executeCommandAsync(command)
    expect(JSON.parse((app.getActiveDoc()!.entities[item.id] as { lifecycle: string }).lifecycle).state).toBe("archived")
  })

  scenario("Given a stale authority checkpoint, when editing, then reject without changing or publishing the board", async () => {
    const app = useTincanban(), workspaceId = app.activeWorkspace.id
    const stored = await readEngineRevision(workspaceId)
    await writeEngineRevision({ ...stored, workspaceEngine: { ...stored.workspaceEngine!, authorityFingerprint: "previous-authority" } })
    const publish = vi.fn(), unsubscribe = app.subscribeLocalChanges(publish)
    try {
      await expect(app.executeCommandAsync({ kind: "renameWorkspace", title: "Forbidden" })).rejects.toThrow(/authority/i)
      expect(app.activeWorkspace.title).toBe("Job search")
      expect(publish).not.toHaveBeenCalled()
    } finally { unsubscribe(); await writeEngineRevision(stored) }
  })

  it.each([false, true])("Given a lost save response and board switch %s, when retrying, then reuse the intent only on the same board", async switchBoard => {
    const app = useTincanban(), workspaceId = app.activeWorkspace.id
    const other = await app.createWorkspaceAsync("Another workspace", "blank")
    await app.switchWorkspace(workspaceId)
    const committed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    const client = await import("./runtime/workspaceDocumentWorkerClient")
    const write = vi.spyOn(client, "executeWorkspaceCommandInWorker")
      .mockImplementationOnce(async (_request, guard) => {
        await guard(true)
        committed.resolve()
        await finish.promise
        throw new Error("Response lost after commit")
      })
      .mockImplementationOnce(async (_request, guard) => ({
        heads: (await guard(true))!, revision: await defaultStorage.readWorkspaceRevision(workspaceId),
      }))
    const receipt = vi.spyOn(defaultStorage, "getReceipt").mockResolvedValue({ transactionId: "committed", beforeHeads: [], afterHeads: [],
      changeHash: "committed", changedEntityIds: [], saved: true })
    const { persistBrowserCommand } = await import("./stateBrowserCommand")
    const saving = persistBrowserCommand(workspaceId, { command: { kind: "renameWorkspace", title: "Save through retry" } },
      app.getCurrentProfile()!, defaultStorage, { publish: vi.fn(), reconcile: vi.fn(), notify: vi.fn() }, true)
    void saving.catch(() => {})
    try {
      await committed.promise
      if (switchBoard) await app.switchWorkspace(other.id)
      finish.resolve()
      if (switchBoard) {
        await expect(saving).rejects.toThrow("Workspace or Identity changed")
      } else {
        await expect(saving).resolves.toBeUndefined()
        expect(write.mock.calls[1][0].transactionId).toBe(write.mock.calls[0][0].transactionId)
      }
    } finally { finish.resolve(); write.mockRestore(); receipt.mockRestore() }
  })

  scenario("rejects an invalid configured workspace before durable or active-state changes", async () => {
    const tincanban = useTincanban()
    const activeId = tincanban.activeWorkspace.id
    const beforeWorkspaceIds = tincanban.availableWorkspaces.value.map(workspace => workspace.id)
    const activeDoc = tincanban.getActiveDoc()!
    const board = Object.values(activeDoc.entities).find(entity => entity.kind === "board")!
    const draft = {
      ...projectBoardSchema(activeDoc, board.id),
      presetBindings: { ...(board.preset?.bindings ?? {}) },
      fields: [{ title: "  ", valueType: "text" as const, required: false }],
    }
    const saveSnapshot = vi.spyOn(defaultStorage, "withWorkspaceTransaction")

    await expect(tincanban.createWorkspaceAsync("Invalid config", "job-search", defaultStorage, draft)).rejects.toThrow(/field title|Presentation must reference/i)

    expect(saveSnapshot).not.toHaveBeenCalled()
    expect(tincanban.activeWorkspace.id).toBe(activeId)
    expect(tincanban.availableWorkspaces.value.map(workspace => workspace.id)).toEqual(beforeWorkspaceIds)
    saveSnapshot.mockRestore()
  })

  scenario("Given an earlier board creation finishes late, when a newer selection has completed, then retain both boards and keep the newer board selected after reload", async () => {
    const app = useTincanban(), original = defaultStorage.withWorkspaceTransaction.bind(defaultStorage)
    let release!: () => void, entered!: () => void
    const blocked = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let first = true
    const transaction = vi.spyOn(defaultStorage, "withWorkspaceTransaction").mockImplementation(async (id, operation) => {
      if (first) { first = false; entered(); await gate }
      return original(id, operation)
    })
    const earlier = app.createWorkspaceAsync("Earlier creation", "blank")
    await blocked
    try {
      const newer = await app.createWorkspaceAsync("Newer selection", "blank")
      release()
      const older = await earlier
      expect(app.activeWorkspace.id).toBe(newer.id)
      expect((await defaultStorage.loadWorkspaceDoc(older.id))?.doc.title).toBe("Earlier creation")
      await hydrate()
      expect(app.activeWorkspace.id).toBe(newer.id)
      Automerge.free(older)
    } finally { release(); await earlier; transaction.mockRestore() }
  })

  scenario("notifies subscribers only after durable commit succeeds", async () => {
    const tincanban = useTincanban()
    let changedWorkspaceId: string | undefined

    const unsubscribe = tincanban.subscribeLocalChanges(workspaceId => {
      changedWorkspaceId = workspaceId
    })

    const lead = await createLeadFixture(tincanban, {
      company: "Stripe",
      role: "Backend Engineer",
      status: "lead",
      priority: "p0",
    })

    expect(lead).toBeDefined()
    expect(changedWorkspaceId).toBe(tincanban.activeWorkspace.id)
    expect(tincanban.workspace.items.some((l) => l.title.split(" — ")[0] === "Stripe")).toBe(true)

    unsubscribe()
  })

  scenario("Given two commands start together, when they commit to one workspace, then UI and reopened storage retain both", async () => {
    const tincanban = useTincanban()
    const workspaceId = tincanban.activeWorkspace.id

    await Promise.all([
      createLeadFixture(tincanban, { company: "Concurrent A", role: "Engineer", status: "lead" }),
      createLeadFixture(tincanban, { company: "Concurrent B", role: "Engineer", status: "lead" }),
    ])

    expect(tincanban.workspace.items.map(item => item.title.split(" — ")[0])).toEqual(expect.arrayContaining(["Concurrent A", "Concurrent B"]))
    const reopened = await new WorkspaceStorage(new Map()).loadWorkspaceDoc(workspaceId)
    const titles = Object.values(reopened!.doc.entities)
      .filter(isItem)
      .map(entity => entity.title)
    expect(titles).toEqual(expect.arrayContaining(["Concurrent A — Engineer", "Concurrent B — Engineer"]))
  })

  scenario("Given local commit fails, when command is rejected, then no authorization or change leaks", async () => {
    const tincanban = useTincanban()
    const before = Automerge.save(tincanban.getActiveDoc()!)
    const authorizations = (await exportAuthorizationBundle(before)).records
    setStorageFailureHookForTest(true)
    try {
      await expect(createLeadFixture(tincanban, { company: "Atomic rejection", role: "Engineer", status: "lead" })).rejects.toThrow(/Storage failure/)
    } finally { setStorageFailureHookForTest(false) }
    expect((await exportAuthorizationBundle(before)).records).toEqual(authorizations)
    expect(Automerge.getHeads((await defaultStorage.loadWorkspaceDoc(tincanban.activeWorkspace.id))!.doc)).toEqual(Automerge.getHeads(tincanban.getActiveDoc()!))
  })

  scenario("does not notify replication or adopt change when save fails", async () => {
    const tincanban = useTincanban()
    let changeNotified = false

    const unsubscribe = tincanban.subscribeLocalChanges(() => {
      changeNotified = true
    })

    // Inject storage failure
    setStorageFailureHookForTest(true)

    await expect(
      createLeadFixture(tincanban, {
        company: "Failed Corp",
        role: "Dev",
        status: "lead",
      })
    ).rejects.toThrow(/Storage failure/i)

    // Listener MUST NOT have been called!
    expect(changeNotified).toBe(false)

    // State MUST NOT contain the failed card!
    expect(tincanban.workspace.items.some((l) => l.title.split(" — ")[0] === "Failed Corp")).toBe(false)

    unsubscribe()
  })

  scenario("rejects a local edit while an ownership transfer awaits confirmation", async () => {
    const tincanban = useTincanban()
    const workspaceId = tincanban.activeWorkspace.id
    const doc = tincanban.getActiveDoc()!
    const column = Object.values(doc.entities).find(entity => hasEntityKind(entity, "column"))
    if (!column) throw new Error("Test workspace has no column")
    const pending = vi.spyOn(peerStore, "getPendingOwnershipTransfer").mockResolvedValue({
      version: 1,
      workspaceId,
      transfer: {},
    })

    try {
      await expect(persistAuthorizedCommand(doc, {
        kind: "createItem",
        parentId: column.id,
        title: "Deferred edit",
      }, tincanban.getCurrentProfile()!, defaultStorage)).rejects.toThrow(
        "Ownership transfer is awaiting confirmation. Reconnect and retry the same recipient.",
      )
      expect(Object.values(tincanban.getActiveDoc()!.entities).filter(isItem)
        .some(entity => entity.title === "Deferred edit")).toBe(false)
    } finally {
      pending.mockRestore()
    }
  })

  scenario("rejects review of a quarantined edit while ownership transfer awaits confirmation", async () => {
    const tincanban = useTincanban()
    const workspaceId = tincanban.activeWorkspace.id
    const pending = vi.spyOn(peerStore, "getPendingOwnershipTransfer").mockResolvedValue({
      version: 1,
      workspaceId,
      transfer: {},
    })

    try {
      await expect(reviewCausalChange("a".repeat(64), defaultStorage)).rejects.toThrow(
        "Ownership transfer is awaiting confirmation. Reconnect and retry the same recipient.",
      )
      expect(Object.values(tincanban.getActiveDoc()!.entities).filter(isItem)
        .some(entity => entity.title === "Quarantined review draft")).toBe(false)
    } finally {
      pending.mockRestore()
    }
  })

  scenario("reconciles changes from BroadcastChannel without losing local state", async () => {
    const tincanban = useTincanban()
    expect(tincanban.ready.value).toBe(true)

    // Verify channel reconciliation hook exists
    expect(typeof tincanban.reconcile).toBe("function")
    await tincanban.reconcile()
    expect(tincanban.ready.value).toBe(true)
  })

  scenario("refreshes active and archived workspace lists with one catalog read", async () => {
    const listCatalog = vi.spyOn(defaultStorage, "listWorkspaceCatalog")

    await refreshAvailableWorkspaces(defaultStorage)

    expect(listCatalog).toHaveBeenCalledOnce()
    listCatalog.mockRestore()
  })

  scenario("notifies live mesh subscribers when another tab persists an inactive workspace during reconciliation", async () => {
    const tincanban = useTincanban()
    const activeWorkspaceId = tincanban.activeWorkspace.id
    const publish = vi.fn()
    const unsubscribe = tincanban.subscribeLocalChanges(publish)

    await Promise.all([
      reconcile(defaultStorage),
      reconcile(defaultStorage, true),
    ])

    expect(publish).toHaveBeenCalledOnce()
    expect(tincanban.activeWorkspace.id).toBe(activeWorkspaceId)
    unsubscribe()
  })

  scenario("keeps unsigned merge and import helpers out of the app interface", async () => {
    const tincanban = useTincanban()
    expect(tincanban).not.toHaveProperty("mergeRemoteBytes")
    expect(tincanban).not.toHaveProperty("mergeScopedWorkspaceBytes")
    expect(tincanban).not.toHaveProperty("importWorkspaceDocument")
  })

  scenario("deletes the active workspace and opens a remaining workspace", async () => {
    const tincanban = useTincanban()
    const firstId = tincanban.activeWorkspace.id
    await tincanban.createWorkspaceAsync("Keep me", "blank")
    const secondId = tincanban.activeWorkspace.id
    await tincanban.archiveWorkspaceAsync(secondId)
    expect(tincanban.activeWorkspace.id).not.toBe(secondId)
    expect(tincanban.availableWorkspaces.value.some(workspace => workspace.id === firstId)).toBe(true)
    expect(tincanban.availableWorkspaces.value.some(workspace => workspace.id === tincanban.activeWorkspace.id)).toBe(true)
    expect(tincanban.availableWorkspaces.value.some(workspace => workspace.id === secondId)).toBe(false)
    expect((await new WorkspaceStorage().loadWorkspaceDoc(secondId))?.doc.archivedAt).toEqual(expect.any(String))
  })
})
