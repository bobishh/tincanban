import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { initializeAutomerge } from "./crdt"
import { bootstrapIdentity, resetIdentityStorageForTest } from "./domain/identity"
import { hydrate, resetStateForTest, useTincanban } from "./state"
import { defaultStorage, setStorageFailureHookForTest } from "./storage"
import * as Automerge from "@automerge/automerge/slim"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given an admitted board, when editing offline and reopening after a failed commit, then preserve its last checkpoint", async () => {
  for (const workspace of [...await defaultStorage.listWorkspaces(), ...await defaultStorage.listArchivedWorkspaces()]) await defaultStorage.purgeWorkspaceForTest(workspace.id)
  resetIdentityStorageForTest(); resetStateForTest(); setStorageFailureHookForTest(false)
  await bootstrapIdentity("Workspace test")
  await hydrate()
  const app = useTincanban()
  await app.createWorkspaceAsync("Workspace test", "blank")
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Saved" })
  const policy = await import("./runtime/workspaceEnginePolicy")
  const evaluate = vi.spyOn(policy, "evaluateWorkspaceCheckpoint")
  const loaded = await defaultStorage.loadWorkspaceDoc(app.activeWorkspace.id)
  expect(loaded?.doc.title).toBe("Saved")
  expect(evaluate).not.toHaveBeenCalled()
  if (loaded) Automerge.free(loaded.doc)
  evaluate.mockRestore()
  setStorageFailureHookForTest(true)
  try { await expect(app.executeCommandAsync({ kind: "renameWorkspace", title: "Rejected" })).rejects.toThrow() }
  finally { setStorageFailureHookForTest(false) }
  resetStateForTest()
  const catalog = vi.spyOn(defaultStorage, "listWorkspaceCatalog")
  await hydrate()
  expect(catalog).toHaveBeenCalledOnce()
  catalog.mockRestore()
  expect(app.activeWorkspace.title).toBe("Saved")
  const original = app.getActiveDoc()!
  const copy = await app.importWorkspaceAsNew(original)
  expect(copy.id).not.toBe(original.id)
  expect(copy.title).toBe("Saved")
}, 30_000)

it("Given an admitted board, when exporting and importing its bundle, then preserve its contents", async () => {
  const app = useTincanban(), id = app.activeWorkspace.id
  const bundle = await import("./recovery/workspaceBundle")
  const result = await bundle.exportStoredWorkspaceBundles({ kind: "workspace-bundle-export", mode: "single", workspaceId: id }, () => {})
  const restored = await bundle.importWorkspaceBundle(new File([Uint8Array.from(result.bytes)], "board.tincanban"))
  expect(restored.importedDocument.id).toBe(id)
  expect(restored.importedDocument.title).toBe("Saved")
})

it("Given an unavailable retained board, when exporting all boards, then refuse an incomplete archive", async () => {
  const personId = useTincanban().getCurrentProfile()!.identity.personId, missing = crypto.randomUUID()
  await defaultStorage.updatePersonalRootForIdentity(personId, root => {
    if (!root) throw new Error("Personal root unavailable")
    root.workspaces[missing] = { workspaceId: missing, documentId: missing, grantHash: "genesis", forgotten: false }
    return root
  })
  try {
    const { exportStoredWorkspaceBundles } = await import("./recovery/workspaceBundle")
    await expect(exportStoredWorkspaceBundles({ kind: "workspace-bundle-export", mode: "all", personId }, () => {})).rejects.toThrow("retained workspace is unavailable")
  } finally {
    await defaultStorage.updatePersonalRootForIdentity(personId, root => {
      if (root) delete root.workspaces[missing]
      return root
    })
  }
})

it("Given a committed command with a lost reply, when the worker receives the same transaction again, then retain one edit and receipt", async () => {
  const app = useTincanban(), profile = app.getCurrentProfile()!, workspaceId = app.activeWorkspace.id
  const transactionId = crypto.randomUUID()
  const { executeStoredWorkspaceCommand } = await import("./runtime/workspaceCommandWorkerOperation")
  const { withWorkspaceCommitGuard } = await import("./runtime/workspaceCommitGuard")
  const request = { kind: "stored-workspace-command" as const, workspaceId, profile, transactionId,
    command: { kind: "renameWorkspace" as const, title: "One edit" } }
  const run = () => withWorkspaceCommitGuard(async () => null, guard => executeStoredWorkspaceCommand({ ...request, guard }))
  await run()
  const firstRevision = await defaultStorage.readWorkspaceRevision(workspaceId)
  const receipt = await defaultStorage.getReceipt(workspaceId, transactionId)
  expect(receipt).toBeDefined()
  await run()
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(firstRevision)
  expect(await defaultStorage.getReceipt(workspaceId, transactionId)).toEqual(receipt)
  const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
  expect(saved?.doc.title).toBe("One edit")
  if (saved) Automerge.free(saved.doc)
})


it("Given an owner snapshot without a checkpoint, only explicit export can copy its original bytes", async () => {
  const { openWorkspaceJournal, transactionDone, readWorkspaceEngineCheckpoint } = await import("./storageJournal")
  const { exportStoredWorkspaceBundles } = await import("./recovery/workspaceBundle")
  const { unzipSync } = await import("fflate")
  const personId = useTincanban().getCurrentProfile()!.identity.personId, id = crypto.randomUUID()
  const original = Automerge.from({ id, title: "Original", ownerPersonId: personId, formatVersion: 2, entities: {} })
  const bytes = Automerge.save(original), heads = Automerge.getHeads(original)
  Automerge.free(original)
  const tx = (await openWorkspaceJournal()).transaction(["snapshots", "revisions"], "readwrite")
  const done = transactionDone(tx)
  tx.objectStore("snapshots").put({ id, workspaceId: id, title: "Original", ownerPersonId: personId, bytes, heads })
  tx.objectStore("revisions").put({ id, workspaceId: id, revision: "untouched" })
  await done
  await defaultStorage.updatePersonalRootForIdentity(personId, root => {
    if (!root) throw new Error("Personal root unavailable")
    root.workspaces[id] = { workspaceId: id, documentId: id, grantHash: "genesis", forgotten: false }
    return root
  })
  try {
    expect(await defaultStorage.loadWorkspaceDoc(id)).toBeFalsy()
    const result = await exportStoredWorkspaceBundles({ kind: "workspace-bundle-export", mode: "all", personId }, () => {})
    const files = Object.values(unzipSync(result.bytes)).map(file => unzipSync(file))
    expect(files.some(file => Buffer.from(file["workspace.automerge"]!).equals(bytes))).toBe(true)
    expect(await readWorkspaceEngineCheckpoint(id)).toBeFalsy()
    expect(await defaultStorage.readWorkspaceRevision(id)).toBe("untouched")
  } finally { await defaultStorage.purgeWorkspaceForTest(id) }
})

it("Given a visitor checkpoint, when the same device enrolls as its owner, rebind through the engine and preserve the board", async () => {
  const { createPeerAdvertisement, planInvitationAuthority } = await import("@meta-uber/mesh-workspace")
  const { openInvitationReplica } = await import("./runtime/workspaceInvitation")
  const { readWorkspaceRevisionRecord, openWorkspaceJournal, transactionDone } = await import("./storageJournal")
  const app = useTincanban(), owner = app.getCurrentProfile()!, workspaceId = app.activeWorkspace.id
  const saved = (await readWorkspaceRevisionRecord(workspaceId))!
  const config = JSON.parse(saved.workspaceEngine!.configuration)
  const envelope = { version: 1 as const, workspaceId, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], transportSecret: "secret", epoch: 1, peers: [] }
  const plan = await planInvitationAuthority({ envelope, localPersonId: owner.identity.personId, localDeviceId: owner.device.deviceId,
    previousCredential: null, previousAuthority: null, peers: [], now: Date.now() })
  const peer = await createPeerAdvertisement(owner, { workspaceId, endpoint: "guest", userAgent: "test" })
  const db = await openWorkspaceJournal()
  const tx = db.transaction("revisions", "readwrite"), done = transactionDone(tx)
  tx.objectStore("revisions").put({ ...saved, revision: "visitor", workspaceEngine: { ...saved.workspaceEngine,
    authorityFingerprint: "visitor", configuration: JSON.stringify({ ...config, localPerson: "visitor",
      localGrant: { hash: "visitor", role: "visitor", epoch: 1 } }) } })
  await done
  await openInvitationReplica({ envelope, profile: owner, peer, restore: true, invitationAuthority: plan,
    invitationRevision: "visitor", assertActive() {} })
  const rebound = (await readWorkspaceRevisionRecord(workspaceId))!
  expect(JSON.parse(rebound.workspaceEngine!.configuration)).toMatchObject({ localPerson: owner.identity.personId, localGrant: null })
  expect(rebound.editorHeads).toEqual(saved.editorHeads)
})
