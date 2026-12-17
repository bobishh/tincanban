import { peerStore } from "../app/peer/peerStore"
import { readFile } from "node:fs/promises"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceRevocation } from "@meta-uber/mesh-workspace"
import { initializeAutomerge } from "../crdt"
import { bootstrapIdentity, resetIdentityStorageForTest, type LocalProfile } from "../domain/identity"
import { createWorkspaceDoc } from "../test/boardFixture"
import { certHashDefault, createDelegatedCertificate, createWorkspaceGrant, createAutomationWorkspaceGrant, defaultProofStore } from "../domain/proofs"
import { publicKeyId, toBase64Url } from "../domain/identity"
import { createWorkspaceOwnershipTransfer, createWorkspaceDeparture, createWorkspaceDeviceRevocation, createWorkspaceRevocation } from "../app/peer/meshRecords"
import { authorityValidationFingerprint, localWorkspaceAdmissionAuthority, workspaceRole, workspaceWritesBlocked } from "./changeAuthorization"
import { recordHistoricalGenesis as recordGenesisAuthority, prepareHistoricalAuthorizations as prepareLocalChangeAuthorizations } from "../app/peer/workspaceSigning.testSupport"

type TestCatalog = {
  revocations?: WorkspaceRevocation[]
  [key: string]: unknown
}
type TestStoredAuthority = {
  workspaceId: string
  ownerPersonId: string
  ownerPublicKey: string
  ownerCertificates?: unknown[]
  localGrant?: unknown
  catalog?: TestCatalog
  [key: string]: unknown
}
const peerStoreState = vi.hoisted(() => ({ credential: null as TestStoredAuthority | null, authority: null as TestStoredAuthority | null }))
vi.mock("../app/peer/peerStore", () => ({ peerStore: {
  getWorkspaceCredential: async () => peerStoreState.credential,
  getWorkspaceAuthority: async () => peerStoreState.authority,
  putWorkspaceAuthority: async (authority: TestStoredAuthority) => { peerStoreState.authority = authority },
  listPeers: async () => [],
} }))
beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})
let owner: LocalProfile, member: LocalProfile
beforeEach(async () => {
  peerStoreState.credential = null
  peerStoreState.authority = null
  resetIdentityStorageForTest(); owner = await bootstrapIdentity("Owner")
  resetIdentityStorageForTest(); member = await bootstrapIdentity("Member")
})
it("Given an enrolled owner device with a delegated certificate, when creating a workspace, then genesis includes the complete verified issuer chain", async () => {
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId, owner.identity.personId, member.device.deviceId,
    member.device.publicKey, await certHashDefault(owner.certificate))
  await defaultProofStore.putCertificate(await certHashDefault(owner.certificate), owner.certificate)
  const enrolled = { ...member, identity: owner.identity, certificate,
    privateKeys: { devicePrivateKey: member.privateKeys.devicePrivateKey } }
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Enrolled owner's board", owner.identity.personId, "blank"))
  const proofs = await recordGenesisAuthority(doc, enrolled)
  expect(proofs).toHaveLength(1)
  expect(proofs[0]?.certificates).toEqual(expect.arrayContaining([certificate, owner.certificate]))
  expect(peerStoreState.authority?.ownerCertificates).toEqual(expect.arrayContaining([certificate, owner.certificate]))
  Automerge.free(doc)
})

it("Given a missing signing ancestor, when preparing a local change authorization, then reject before creating an unverifiable record", async () => {
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, member.device.deviceId, member.device.publicKey, await certHashDefault(owner.certificate))
  const enrolled = { ...member, identity: owner.identity, certificate,
    privateKeys: { devicePrivateKey: member.privateKeys.devicePrivateKey } }
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Missing signer ancestor", owner.identity.personId, "blank"))
  await recordGenesisAuthority(doc, owner)
  const pool = vi.spyOn(defaultProofStore, "listCertificates").mockResolvedValue([])
  try { await expect(prepareLocalChangeAuthorizations(doc, enrolled, ["change"])).rejects.toThrow(/ancestor|chain/i) }
  finally { pool.mockRestore(); Automerge.free(doc) }
})

it("Given a mismatched private signer, when preparing a local change authorization, then reject its certified key mismatch", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Mismatched signer", owner.identity.personId, "blank"))
  try {
    await recordGenesisAuthority(doc, owner)
    await expect(prepareLocalChangeAuthorizations(doc, { ...owner, privateKeys: { devicePrivateKey: member.privateKeys.devicePrivateKey } }, ["change"])).rejects.toThrow(/key|signer/i)
  } finally { Automerge.free(doc) }
})

it("Given authority changing while a local proof is signed, when signing finishes, then reject the stale record", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Signing race", owner.identity.personId, "blank"))
  const original = crypto.subtle.sign.bind(crypto.subtle)
  const sign = vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args) => {
    const result = await original(...args)
    if (new TextDecoder().decode(args[2] as ArrayBuffer).includes('"workspace-changes"')) {
      peerStoreState.authority = { version: 1, workspaceId: doc.id, ownerPersonId: owner.identity.personId,
        ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], epoch: 2, catalog: {} }
    }
    return result
  })
  try { await expect(prepareLocalChangeAuthorizations(doc, owner, ["change"])).rejects.toThrow(/authority|stale/i) }
  finally { sign.mockRestore(); Automerge.free(doc) }
})

it("Given two valid enrolled devices, When stored certificate order changes, Then local admission and its race guard keep identical authority fingerprints", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Certificate representation", owner.identity.personId, "blank"))
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
  const second = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, await publicKeyId(publicKey), publicKey, await certHashDefault(owner.certificate))
  const stored = { version: 1 as const, workspaceId: doc.id, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate, second], epoch: 1, updatedAt: "first", catalog: {} }
  peerStoreState.authority = stored
  peerStoreState.credential = stored
  const before = await localWorkspaceAdmissionAuthority(doc)
  const reversed = { ...stored, ownerCertificates: [...stored.ownerCertificates].reverse(), updatedAt: "second" }
  peerStoreState.authority = reversed
  peerStoreState.credential = reversed
  expect(authorityValidationFingerprint(reversed)).toBe(authorityValidationFingerprint(stored))
  expect((await localWorkspaceAdmissionAuthority(doc)).fingerprint).toBe(before.fingerprint)
  Automerge.free(doc)
})

it("Given changing stored authority, when capturing admission context, then evidence and its fingerprint describe one verified snapshot and the next capture observes the change", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Authority capture", owner.identity.personId, "blank"))
  const first = { version: 1 as const, workspaceId: doc.id, ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], epoch: 1, updatedAt: "first", catalog: {} }
  const next = { ...first, epoch: 2, updatedAt: "next" }
  const read = vi.spyOn(peerStore, "getWorkspaceAuthority").mockResolvedValueOnce(first).mockResolvedValue(next)
  try {
    const captured = await localWorkspaceAdmissionAuthority(doc)
    expect(captured.credentialFingerprint).toBe(authorityValidationFingerprint(first))
    expect((await localWorkspaceAdmissionAuthority(doc)).credentialFingerprint).toBe(authorityValidationFingerprint(next))
    expect(read).toHaveBeenCalledTimes(2)
  } finally { read.mockRestore(); Automerge.free(doc) }
})

it("Given a compact transferred workspace, when preparing local authority, then preserve the immutable genesis owner", async () => {
  resetIdentityStorageForTest(); const successor = await bootstrapIdentity("Successor")
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Transferred compact", owner.identity.personId, "blank"))
  const transfer = await createWorkspaceOwnershipTransfer(owner, doc.id, {
    personId: successor.identity.personId, publicKey: successor.identity.publicKey, certificates: [successor.certificate],
  }, Automerge.getHeads(doc), 2)
  const genesis = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] }
  peerStoreState.authority = { version: 1, workspaceId: doc.id, genesisOwnerPersonId: owner.identity.personId,
    ownerPersonId: successor.identity.personId, ownerPublicKey: successor.identity.publicKey,
    ownerCertificates: [successor.certificate], ownerHistory: [genesis], epoch: 2,
    updatedAt: new Date().toISOString(), catalog: { ownershipTransfers: [transfer] } }

  const compactProjection = { id: doc.id, ownerPersonId: successor.identity.personId }
  const evidence = await localWorkspaceAdmissionAuthority(compactProjection)
  expect(evidence.authority.genesisOwner).toEqual(genesis)
  expect(evidence.authority.currentOwner.personId).toBe(successor.identity.personId)
  Automerge.free(doc)
})

it("derives local owner, editor, visitor, revocation, departure, renewal, and device removal from Rust", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Access decision", owner.identity.personId, "blank"))
  peerStoreState.authority = {
    workspaceId: doc.id, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], ownerHistory: [], epoch: 1, catalog: {},
  }
  await expect(workspaceRole(doc, owner)).resolves.toBe("owner")

  const editorGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "editor", 1)
  peerStoreState.authority.localGrant = editorGrant
  await expect(workspaceRole(doc, member)).resolves.toBe("editor")
  peerStoreState.authority.localGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "visitor", 1)
  await expect(workspaceRole(doc, member)).resolves.toBe("visitor")

  peerStoreState.authority.localGrant = editorGrant
  peerStoreState.authority.catalog = { revocations: [await createWorkspaceRevocation(owner, doc.id,
    member.identity.personId, 2, Automerge.getHeads(doc))] }
  await expect(workspaceRole(doc, member)).resolves.toBe("visitor")
  peerStoreState.authority.localGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "editor", 3)
  await expect(workspaceRole(doc, member)).resolves.toBe("editor")

  peerStoreState.authority.localGrant = editorGrant
  peerStoreState.authority.catalog = { departures: [await createWorkspaceDeparture(member, doc.id, 2, Automerge.getHeads(doc), [member.certificate])] }
  await expect(workspaceRole(doc, member)).resolves.toBe("visitor")
  peerStoreState.authority.localGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "editor", 3)
  await expect(workspaceRole(doc, member)).resolves.toBe("editor")

  peerStoreState.authority.catalog = { deviceRevocations: [await createWorkspaceDeviceRevocation(owner, doc.id,
    member.identity.personId, member.device.deviceId, Automerge.getHeads(doc), [owner.certificate])] }
  await expect(workspaceRole(doc, member)).resolves.toBe("visitor")
})

it("Given a forged durable authority and a valid active credential, when role is recovered, then the forged authority cannot grant editor access", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Forged authority", owner.identity.personId, "blank"))
  const localGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "editor")
  peerStoreState.credential = {
    workspaceId: doc.id, ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate], localGrant, ownerHistory: [], catalog: {}, epoch: 1,
  }
  peerStoreState.authority = {
    ...peerStoreState.credential, ownerPersonId: "forged-owner", ownerPublicKey: "forged-key",
    ownerHistory: [{ personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] }],
  }

  await expect(workspaceRole(doc, member)).resolves.toBe("visitor")
})

it("Given malformed stored authority and an owner profile, When local admission binds its context, Then profile fallback cannot hide the invalid authority", async () => {
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Invalid stored authority", owner.identity.personId, "blank"))
  peerStoreState.authority = { version: 1, workspaceId: doc.id, genesisOwnerPersonId: owner.identity.personId,
    ownerPersonId: owner.identity.personId, ownerPublicKey: "forged-key", ownerCertificates: [owner.certificate],
    ownerHistory: [], catalog: {}, epoch: 1 }
  await expect(localWorkspaceAdmissionAuthority(doc)).rejects.toThrow("Workspace authority could not be verified")
})

it("Given a real signed automation grant, When its exact expiry arrives without changed authority, Then the Rust access policy removes automation access immediately", async () => {
  const now = Date.now(), expiresAt = now + 1
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Signed automation expiry", owner.identity.personId, "blank"))
    const board = Object.values(doc.entities).find(entity => entity.kind === "board")!
    const columns = Object.values(doc.entities).filter(entity => entity.kind === "column")
    const localGrant = await createAutomationWorkspaceGrant(owner, doc.id, member.identity.personId, {
      version: 1, boardId: board.id, columns: { lead: columns[0]!.id, interview: columns[1]!.id, rejected: columns[2]!.id },
      fieldIds: ["company"], expiresAt,
    })
    peerStoreState.authority = { version: 1, workspaceId: doc.id, genesisOwnerPersonId: owner.identity.personId,
      ownerPersonId: owner.identity.personId, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
      localGrant, ownerHistory: [], catalog: {}, epoch: 1 }
    await expect(workspaceRole(doc, member)).resolves.toBe("automation")
    clock.mockReturnValue(expiresAt)
    await expect(workspaceRole(doc, member)).resolves.toBe("visitor")
  } finally { clock.mockRestore() }
})

it("Given a current owner authority with a historical owner grant, when role is recovered, then the legitimate historical grant remains editor access", async () => {
  resetIdentityStorageForTest(); const successor = await bootstrapIdentity("Successor")
  const doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Historical authority", owner.identity.personId, "blank"))
  const localGrant = await createWorkspaceGrant(owner, doc.id, member.identity.personId, "editor")
  const transfer = await createWorkspaceOwnershipTransfer(owner, doc.id, {
    personId: successor.identity.personId, publicKey: successor.identity.publicKey, certificates: [successor.certificate],
  }, Automerge.getHeads(doc), 2)
  peerStoreState.authority = {
    workspaceId: doc.id, ownerPersonId: successor.identity.personId, ownerPublicKey: successor.identity.publicKey,
    ownerCertificates: [successor.certificate], localGrant, epoch: 2, catalog: {},
    ownerHistory: [{ personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] }],
  }
  peerStoreState.authority.catalog = { ownershipTransfers: [transfer] }

  await expect(workspaceRole(doc, member)).resolves.toBe("editor")
})

it("Given one local ownership transfer before mesh startup, when write access is checked, then Rust runtime is not required", async () => {
  peerStoreState.credential = {
    version: 1,
    workspaceId: "local-transfer-before-runtime",
    ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey,
    ownerCertificates: [owner.certificate],
    transportSecret: "test-secret",
    updatedAt: new Date().toISOString(),
    epoch: 1,
    catalog: { ownershipTransfers: [
      { payload: { epoch: 2, fromOwnerPersonId: "owner", toOwnerPersonId: "alice" } },
    ] },
  }

  await expect(workspaceWritesBlocked("workspace")).resolves.toBe(false)
})
