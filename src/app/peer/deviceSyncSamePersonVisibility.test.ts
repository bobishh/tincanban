import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createDeviceEnrollmentInvite, encodePairingFrame } from "@meta-uber/mesh-pairing"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createPersonalRoot } from "../../domain/personalRoot"
import { certHashDefault } from "../../domain/proofs"
import { defaultStorage } from "../../storage"
import { confirmIdentityAuthorityFixture } from "../identity/identityAuthority.testSupport"
import { createSamePersonWorkspaceBootstrap } from "../identity/enrollment"
import { readIdentityAuthorityView } from "../identity/identityAuthorityStore"
import { receiveApprovedIdentityWorkspace } from "../identity/deviceSyncSamePersonWorkspace"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"
import { peerStore } from "./peerStore"
import * as workspaceInvitation from "../../runtime/workspaceInvitation"
import type { OwnerReconnectPort } from "./ownerReconnectPort"
import type { SyncConnection } from "./transport"

beforeEach(() => { vi.restoreAllMocks(); resetIdentityStorageForTest() })
afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const profile = await bootstrapIdentity()
  const root = createPersonalRoot(profile, await certHashDefault(profile.certificate))
  await defaultStorage.savePersonalRoot(root)
  await confirmIdentityAuthorityFixture(root, [profile.certificate])
  const authorityView = (await readIdentityAuthorityView(profile.identity.personId))!
  const workspaceId = crypto.randomUUID()
  const invite = createDeviceEnrollmentInvite("source", "secret", profile)
  const bytes = await createSamePersonWorkspaceBootstrap({ invite, profile,
    recipientDeviceId: profile.device.deviceId, recipientPublicKey: profile.device.publicKey,
    authorityView, workspace: { id: workspaceId, title: "Retained board", reference: {
      workspaceId, documentId: workspaceId, grantHash: "approved", forgotten: false } },
    meshWorkspaces: [{ workspaceId, ownerPersonId: profile.identity.personId,
      ownerPublicKey: profile.identity.publicKey }], grants: [], storage: [], identityStorage: [] })
  const doc = { id: workspaceId, ownerPersonId: profile.identity.personId }
  const publish = vi.fn(async () => {
    // Synchronous observer of the newly admitted board, as in switchWorkspace after discovery.
    await localWorkspaceAdmissionAuthority(doc)
  })
  vi.spyOn(workspaceInvitation, "syncApprovedWorkspaces").mockImplementation(publish)
  const install = vi.fn(async () => {
    expect(validate).toHaveBeenCalledTimes(1)
    await peerStore.putWorkspaceCredential({ version: 1, workspaceId,
      ownerPersonId: profile.identity.personId, ownerPublicKey: profile.identity.publicKey,
      ownerCertificates: [profile.certificate], transportSecret: "t".repeat(43),
      epoch: 1, updatedAt: new Date().toISOString() })
  })
  const validate = vi.fn(async () => ({ entries: [], install }))
  const mesh = { prepareInvitation: validate, createGuestAdvertisements: async () => [{}],
    prepareOwnerWorkspaceTransfer: vi.fn(async () => "receiver") } as unknown as OwnerReconnectPort
  const stream = { send: async () => {}, closeSend: async () => {},
    read: async () => encodePairingFrame("enroll-complete", invite.secret, new Uint8Array()) }
  const connection = { openStream: async () => stream } as unknown as SyncConnection
  let current = true
  const receive = () => receiveApprovedIdentityWorkspace({ profile, mesh, localEndpointId: "receiver", connection, invite, bytes,
    getProfile: async () => profile, isCurrent: () => current })
  return { receive, validate, publish, install, workspaceId, profile, cancel: () => { current = false } }
}

it("Given the same board is already catalogued with another grant reference, when verified device bootstrap arrives, then retain the local reference and finish authorized delivery", async () => {
  const f = await fixture()
  const reference = { workspaceId: f.workspaceId, documentId: f.workspaceId, grantHash: "already-verified-local-grant", forgotten: false }
  await defaultStorage.updatePersonalRootForIdentity(f.profile.identity.personId, root => {
    root!.workspaces[f.workspaceId] = reference
    return root
  })
  await f.receive()
  expect(f.validate).toHaveBeenCalledOnce()
  expect(f.install).toHaveBeenCalledOnce()
  expect(f.publish).toHaveBeenCalledOnce()
  expect((await defaultStorage.loadPersonalRoot())!.workspaces[f.workspaceId]).toEqual(reference)
})

it.each([{ forgotten: true }, { documentId: "another-document" }, { workspaceId: "another-workspace" }])("Given an incompatible local catalog reference %j, when approved bootstrap arrives, then preserve that reference and reject delivery", async conflict => {
  const f = await fixture()
  const reference = { workspaceId: f.workspaceId, documentId: f.workspaceId, grantHash: "approved", forgotten: false, ...conflict }
  await defaultStorage.updatePersonalRootForIdentity(f.profile.identity.personId, root => {
    root!.workspaces[f.workspaceId] = reference
    return root
  })
  await expect(f.receive()).rejects.toThrow("Workspace catalog conflicts")
  expect(f.install).not.toHaveBeenCalled()
  expect(f.publish).not.toHaveBeenCalled()
  expect((await defaultStorage.loadPersonalRoot())!.workspaces[f.workspaceId]).toEqual(reference)
})

it("Given a verified same-person board, when its history becomes visible, then write authority is already installed", async () => {
  const f = await fixture()
  await f.receive()
  expect(f.publish).toHaveBeenCalledTimes(1)
  expect(f.install).toHaveBeenCalledTimes(1)
})

it("Given interrupted authority installation, when the same bootstrap retries, then no board was exposed before verified access", async () => {
  const f = await fixture()
  f.install.mockRejectedValueOnce(new Error("Authority storage unavailable"))
  await expect(f.receive()).rejects.toThrow("Authority storage unavailable")
  expect(f.publish).not.toHaveBeenCalled()
  f.validate.mockClear()
  await f.receive()
  expect(f.publish).toHaveBeenCalledTimes(1)
  expect(f.install).toHaveBeenCalledTimes(2)
})

it("Given a rejected journal, when a same-person bootstrap retries, then publish the catalog only after admission succeeds", async () => {
  const f = await fixture()
  f.publish.mockRejectedValueOnce(new Error("History proof rejected"))
  await expect(f.receive()).rejects.toThrow("History proof rejected")
  expect((await defaultStorage.loadPersonalRoot())!.workspaces[f.workspaceId]).toBeUndefined()
  f.validate.mockClear()
  await f.receive()
  expect((await defaultStorage.loadPersonalRoot())!.workspaces[f.workspaceId]?.workspaceId).toBe(f.workspaceId)
})

it("Given the identity changes during access installation, when the old bootstrap resumes, then its board stays unpublished", async () => {
  const f = await fixture()
  f.install.mockImplementationOnce(async () => { f.cancel() })
  await expect(f.receive()).rejects.toThrow("Identity workspace transfer was cancelled")
  expect(f.publish).not.toHaveBeenCalled()
})
