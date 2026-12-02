import { readFile } from "node:fs/promises"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { initializeAutomerge } from "../crdt"
import { bootstrapIdentity } from "../domain/identity"
import { createWorkspaceDoc } from "../test/boardFixture"
import { executeCommand } from "../domain/commands"
import { importIncomingWorkspaceHistory, exportDocumentAuthorizationBundle,
  prepareLocalChangeAuthorizations, recordGenesisAuthority } from "./changeAuthorization"
import { persistDeltaCommand, reusableDeltaAdmission } from "../stateDeltaAdmission"
import { WorkspaceStorage } from "../storage"
import { putRecords } from "./workspaceChangeProofStore"
import type { WorkspaceAuthorityRecord } from "./peerStore"
import * as deltaJournal from "../workspaceDeltaJournal"

const stored = vi.hoisted(() => ({ authority: null as WorkspaceAuthorityRecord | null }))
vi.mock("@automerge/automerge/slim", async importOriginal => {
  const original = await importOriginal<typeof Automerge>()
  return { ...original, save: vi.fn(original.save) }
})
vi.mock("./peerStore", () => ({ peerStore: {
  getWorkspaceAuthority: async () => stored.authority,
  getWorkspaceCredential: async () => null,
} }))
beforeEach(() => { stored.authority = null })
beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

async function fixture() {
  const profile = await bootstrapIdentity("Checkpoint test")
  const base = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Board", profile.identity.personId, "blank"))
  await recordGenesisAuthority(base, profile)
  const bundle = await exportDocumentAuthorizationBundle(base, profile)
  const admitted = await importIncomingWorkspaceHistory(base, bundle)
  const evidence = { bytes: admitted.rawBytes, decisions: admitted.decisions,
    authorizationEvidence: admitted.authorizationEvidence, admissionCheckpoint: admitted.admissionCheckpoint }
  const storage = new WorkspaceStorage()
  await storage.withWorkspaceTransaction(base.id, transaction => transaction.commitWorkspace(
    base, Automerge.save(base), admitted.verifiedAuthorizations, undefined, evidence))
  expect(await storage.withWorkspaceTransaction(base.id, transaction => reusableDeltaAdmission(base, transaction, profile))).toBeDefined()
  const result = await executeCommand(base, { kind: "renameWorkspace", title: "Local edit" }, profile)
  if (!result.ok) throw new Error(result.error.message)
  const { newDoc, receipt } = result.value
  const changeBytes = Automerge.getLastLocalChange(newDoc)!
  const authorizations = await prepareLocalChangeAuthorizations(newDoc, profile, [receipt.changeHash])
  const authority: WorkspaceAuthorityRecord = { version: 1, workspaceId: base.id, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], epoch: 2,
    updatedAt: new Date().toISOString(), catalog: {} }
  const extend = () => storage.withWorkspaceTransaction(base.id, transaction => persistDeltaCommand(base, result.value, changeBytes, authorizations, profile, transaction, "owner"))
  return { base, profile, authorizations, authority, extend, storage }
}

it.each(["rights", "proofs"])("Given changed %s after admission, When a local command saves, Then the checkpoint cannot extend", async changed => {
  const f = await fixture()
  if (changed === "rights") stored.authority = f.authority
  else await putRecords(f.base.id, f.authorizations)
  await expect(f.extend()).resolves.toBeUndefined()
})

it("Given an unchanged validated frontier, when the next command checks admission, then skip full saves and Native basis lookup", async () => {
  const f = await fixture()
  const basis = vi.spyOn(f.storage, "getVerifiedReceivedHistoryBaseline").mockRejectedValue(new Error("cold Native basis lookup"))
  const save = vi.mocked(Automerge.save)
  save.mockClear()
  try {
    await expect(f.storage.withWorkspaceTransaction(f.base.id, transaction => reusableDeltaAdmission(f.base, transaction, f.profile))).resolves.toBeDefined()
    expect(basis).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  } finally { basis.mockRestore() }
})

it("Given a local delta commit, When a fresh instance loads, Then document and catalog use the atomic frontier", async () => {
  const f = await fixture()
  expect((await f.extend())?.title).toBe("Local edit")
  expect((await new WorkspaceStorage().loadWorkspaceDoc(f.base.id))?.doc.title).toBe("Local edit")
  expect((await new WorkspaceStorage().listWorkspaces()).find(record => record.id === f.base.id)?.title).toBe("Local edit")
})

it("Given an expanded workspace journal, when a peer requests authorization, then export basis and tail signatures without saving the document", async () => {
  const f = await fixture()
  const root = { id: f.base.id, ownerPersonId: f.base.ownerPersonId }
  const basis = await exportDocumentAuthorizationBundle(root, f.profile)
  expect((await f.extend())?.title).toBe("Local edit")
  const save = vi.mocked(Automerge.save)
  save.mockClear()

  const exported = await exportDocumentAuthorizationBundle(root, f.profile)
  expect(exported.records.map(record => record.signed.signature).sort()).toEqual(
    [...basis.records, ...f.authorizations].map(record => record.signed.signature).sort())
  expect(save).not.toHaveBeenCalled()
})

it("Given an authority change during local validation, When extending the checkpoint, Then no admitted result is returned", async () => {
  const f = await fixture()
  const prepare = deltaJournal.prepareWorkspaceDelta
  const authority = vi.spyOn(deltaJournal, "prepareWorkspaceDelta").mockImplementation(async (...args) => {
    const delta = await prepare(...args)
    stored.authority = f.authority
    return delta
  })
  try {
    await expect(f.extend()).rejects.toThrow(/authority changed during validation/)
    expect((await f.storage.readDeltaFrontier(f.base.id))?.revision).toBe(0)
    expect((await f.storage.loadWorkspaceDoc(f.base.id))?.doc.title).toBe(f.base.title)
  }
  finally { authority.mockRestore() }
})
