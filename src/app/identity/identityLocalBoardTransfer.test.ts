import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import * as Automerge from "@automerge/automerge/slim"
import { readFile } from "node:fs/promises"
import { createDeviceAuthorizationApproval, createDeviceAuthorizationRequest, createIdentityAuthorityView, profileFromIdentitySeedForDevice,
  verifyDeviceAuthorizationApproval,
} from "@meta-uber/mesh-identity"
import { initializeAutomerge } from "../../crdt"
import { adoptApprovedApplicationDevice, bootstrapIdentity, resetIdentityStorageForTest, type LocalProfile } from "../../domain/identity"
import { createWorkspaceDoc } from "../../test/boardFixture"
import { executeCommand } from "../../domain/commands"
import { defaultStorage } from "../../storage"
import { persistWorkspaceGenesis } from "../../runtime/workspaceGenesis"
import { persistAuthorizedCommand } from "../../statePersistence"
import { peerStore } from "../peer/peerStore"
import { workspaceRole } from "../../runtime/changeAuthorization"
import { completePendingLocalWorkspaceOwnershipTransfer, transferLocallyOwnedWorkspaces } from "../peer/localWorkspaceOwnership"
import { ownershipTransfers } from "../peer/workspaceCredentialCatalog"
import type { PeerStore } from "../peer/peerStore"
import { createPersonalRoot } from "../../domain/personalRoot"
import { rootIdentityProfileState } from "../../domain/identityProfileRoot"
import { mergeIdentityAuthorityView } from "./identityAuthorityStore"

beforeAll(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, operation: () => Promise<unknown>) => operation() } })
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"), { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

beforeEach(resetIdentityStorageForTest)

async function saveEditedBoard(workspaceId: string, owner: LocalProfile) {
  const genesis = await persistWorkspaceGenesis(workspaceId, { kind: "new",
    document: createWorkspaceDoc(workspaceId, "Guest board", owner.identity.personId, "blank") }, owner, defaultStorage)
  try { return await persistAuthorizedCommand(genesis, { kind: "renameWorkspace", title: "Edited guest board" }, owner, defaultStorage) }
  finally { Automerge.free(genesis) }
}

it.each(["unshared", "connected"])("Given a %s guest-owned edited board and an approved Bo identity for the same app key, When adopting with Add, Then Bo gets signed owner rights and existing board history stays intact", async connection => {
  const guest = await bootstrapIdentity("Local guest")
  const bo = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(31), "Bo", new Uint8Array(32).fill(32))
  const workspaceId = crypto.randomUUID()
  const doc = await saveEditedBoard(workspaceId, guest)
  const credential = { version: 1 as const, workspaceId, ownerPersonId: guest.identity.personId,
    ownerPublicKey: guest.identity.publicKey, ownerCertificates: [guest.certificate], transportSecret: "A".repeat(32),
    epoch: 1, updatedAt: new Date().toISOString() }
  if (connection === "connected") await peerStore.putWorkspaceCredential(credential)

  const request = await createDeviceAuthorizationRequest(guest, { applicationOrigin: "https://boards.example",
    challenge: "a".repeat(64), expiresAt: Date.now() + 60_000 })
  const approval = await createDeviceAuthorizationApproval(bo, request, { applicationOrigin: "https://boards.example",
    challenge: request.payload.challenge })
  const verified = await verifyDeviceAuthorizationApproval(approval, request, { expectedExistingProfile: guest })
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(bo.identity,
    { certificates: verified.certificates, revocations: [] }, await rootIdentityProfileState(createPersonalRoot(bo, "certificate"))))
  const originalHeads = Automerge.getHeads(doc).sort()
  const originalChanges = Automerge.getAllChanges(doc)
  await expect(transferLocallyOwnedWorkspaces({ sourceProfile: guest, approvedTarget: verified,
    workspaceIds: [workspaceId, "missing-workspace"] }))
    .rejects.toThrow("Current local workspace owner authority is unavailable")
  expect((await peerStore.getWorkspaceCredential(workspaceId))?.ownerPersonId).toBe(guest.identity.personId)

  let ownerReferences: Awaited<ReturnType<typeof transferLocallyOwnedWorkspaces>> = []
  const adopted = await adoptApprovedApplicationDevice(approval, request, guest, async (approved, ensureCurrent) => {
    ownerReferences = await transferLocallyOwnedWorkspaces({ sourceProfile: guest, approvedTarget: approved,
      workspaceIds: [workspaceId], ensureCurrent })
  })

  expect(adopted.identity.personId).toBe(bo.identity.personId)
  expect(adopted.device.deviceId).toBe(guest.device.deviceId)
  expect(adopted.privateKeys.devicePrivateKey).toBe(guest.privateKeys.devicePrivateKey)
  expect(ownerReferences).toEqual([{ workspaceId, ownerGrantHash: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) }])
  const transferred = await peerStore.getWorkspaceCredential(workspaceId)
  expect(ownershipTransfers(transferred!).at(-1)?.payload.workspaceHeads).toEqual(originalHeads)
  const saved = (await defaultStorage.loadWorkspaceDoc(workspaceId))!
  expect(saved.heads).toEqual(originalHeads)
  expect(Automerge.getAllChanges(saved.doc)).toEqual(originalChanges)
  expect(saved.doc.title).toBe("Edited guest board")
  expect(await workspaceRole(saved.doc, adopted)).toBe("owner")
  await completePendingLocalWorkspaceOwnershipTransfer({ profile: adopted,
    registerOwnerReference: async () => {} })

  const column = Object.values(doc.entities).find(entity => "kind" in entity && entity.kind === "column")!
  const edit = await executeCommand(doc, { kind: "createItem", parentId: column.id, title: "Bo edit" }, adopted)
  expect(edit.ok).toBe(true)
  if (edit.ok) {
    expect(edit.value.newDoc.id).toBe(workspaceId)
    expect(edit.value.newDoc.title).toBe("Edited guest board")
    expect(Automerge.getAllChanges(edit.value.newDoc)).toEqual(expect.arrayContaining(originalChanges))
    expect(Object.values(edit.value.newDoc.entities).some(entity => !("kind" in entity) && entity.title === "Bo edit")).toBe(true)
  }
  Automerge.free(saved.doc)
  Automerge.free(doc)
}, 30_000)

it("Given a crash after owner credential commit, When the approved transfer resumes, Then peer authority and root reference finish idempotently", async () => {
  const guest = await bootstrapIdentity("Local guest")
  const bo = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(41), "Bo", new Uint8Array(32).fill(42))
  const workspaceId = crypto.randomUUID()
  Automerge.free(await saveEditedBoard(workspaceId, guest))
  const credential = { version: 1 as const, workspaceId, ownerPersonId: guest.identity.personId,
    ownerPublicKey: guest.identity.publicKey, ownerCertificates: [guest.certificate], transportSecret: "B".repeat(32),
    epoch: 1, updatedAt: new Date().toISOString() }
  await peerStore.putWorkspaceCredential(credential)
  const guestPeer = { workspaceId, deviceId: "guest-peer", personId: guest.identity.personId,
    endpoint: "iroh://guest", transportSecret: "C".repeat(32), role: "owner" as const,
    lastSeen: new Date().toISOString() }
  await peerStore.upsertPeer(guestPeer)
  const request = await createDeviceAuthorizationRequest(guest, { applicationOrigin: "https://boards.example",
    challenge: "b".repeat(64), expiresAt: Date.now() + 60_000 })
  const approval = await createDeviceAuthorizationApproval(bo, request, { applicationOrigin: "https://boards.example",
    challenge: request.payload.challenge })
  const verified = await verifyDeviceAuthorizationApproval(approval, request, { expectedExistingProfile: guest })
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(bo.identity,
    { certificates: verified.certificates, revocations: [] }, await rootIdentityProfileState(createPersonalRoot(bo, "certificate"))))
  let failFirstPeerWrite = true
  const interruptedStore = new Proxy(peerStore, { get(target, property) {
    if (property === "upsertPeer") return async (peer: Parameters<PeerStore["upsertPeer"]>[0]) => {
      if (failFirstPeerWrite) { failFirstPeerWrite = false; throw new Error("simulated interruption after credential commit") }
      return target.upsertPeer(peer)
    }
    const value = Reflect.get(target, property, target) as unknown
    return typeof value === "function" ? value.bind(target) : value
  } }) as PeerStore

  const projection = await import("../../runtime/workspaceAuthorityProjection")
  const actualPublish = projection.publishVerifiedWorkspaceAuthorityProjection
  const publish = vi.spyOn(projection, "publishVerifiedWorkspaceAuthorityProjection")
    .mockRejectedValueOnce(new Error("simulated interruption after checkpoint"))
    .mockImplementation(actualPublish)
  await expect(transferLocallyOwnedWorkspaces({ sourceProfile: guest, approvedTarget: verified, workspaceIds: [workspaceId],
    store: interruptedStore })).rejects.toThrow("simulated interruption after checkpoint")
  const { readWorkspaceRevisionRecord } = await import("../../storageJournal")
  expect((await readWorkspaceRevisionRecord(workspaceId))?.recoveryPending).toBe(true)
  await expect(defaultStorage.loadWorkspaceDoc(workspaceId)).rejects.toThrow(/pending/i)
  await expect(transferLocallyOwnedWorkspaces({ sourceProfile: guest, approvedTarget: verified, workspaceIds: [workspaceId],
    store: interruptedStore })).rejects.toThrow("simulated interruption")
  expect((await peerStore.getWorkspaceCredential(workspaceId))?.ownerPersonId).toBe(bo.identity.personId)
  expect((await peerStore.getPeer(workspaceId, guestPeer.deviceId))?.role).toBe("owner")
  expect(await completePendingLocalWorkspaceOwnershipTransfer({ profile: guest,
    registerOwnerReference: async () => {} })).toEqual([])

  const references = await transferLocallyOwnedWorkspaces({ sourceProfile: guest, approvedTarget: verified,
    workspaceIds: [workspaceId] })
  expect((await peerStore.getPeer(workspaceId, guestPeer.deviceId))?.role).toBe("editor")
  const adopted = await adoptApprovedApplicationDevice(approval, request, guest, async () => {})
  const registered: Array<{ workspaceId: string; ownerGrantHash: string }> = []
  const wrongTarget = { ...adopted, identity: { ...adopted.identity, publicKey: "wrong-public-key" } }
  await expect(completePendingLocalWorkspaceOwnershipTransfer({ profile: wrongTarget,
    registerOwnerReference: async () => { throw new Error("must not register") } })).rejects.toThrow("approved Identity adoption")
  const finalized = await completePendingLocalWorkspaceOwnershipTransfer({ profile: adopted,
    registerOwnerReference: async reference => { registered.push(reference) } })
  expect(finalized).toEqual(references)
  expect(registered).toEqual(references)
  expect(await completePendingLocalWorkspaceOwnershipTransfer({ profile: adopted,
    registerOwnerReference: async () => {} })).toEqual([])
  publish.mockRestore()
}, 30_000)
