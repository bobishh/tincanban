import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { createDeviceEnrollmentInvite } from "@meta-uber/mesh-pairing"
import { createIdentityAuthorityView, publicKeyId } from "@meta-uber/mesh-identity"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, resetIdentityStorageForTest, toBase64Url } from "../../domain/identity"
import { certHashDefault, createDelegatedCertificate } from "../../domain/proofs"
import { rootIdentityProfileState } from "../../domain/identityProfileRoot"
import { defaultStorage } from "../../storage"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { mergeIdentityAuthorityView } from "./identityAuthorityStore"
import { recordEnrollmentWorkspaceReceipt } from "./enrollmentWorkspaceReceipt"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given an offline enrolled owner device, when its workspace access is revoked and retried, then one signed checkpoint record survives", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const profile = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspaceId = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Offline device board" })
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
  const deviceId = await publicKeyId(publicKey)
  const certificate = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey!, profile.device.deviceId,
    profile.identity.personId, deviceId, publicKey, await certHashDefault(profile.certificate))
  const root = await defaultStorage.loadPersonalRoot()
  if (!root) throw new Error("Identity root unavailable")
  const view = await createIdentityAuthorityView(profile.identity, { certificates: [profile.certificate, certificate], revocations: [] }, await rootIdentityProfileState(root))
  await mergeIdentityAuthorityView(view)
  const invite = createDeviceEnrollmentInvite("receipt-endpoint", "private-secret", profile)
  await recordEnrollmentWorkspaceReceipt({ workspaceId, genesisOwner: profile.identity.personId, invite, profile,
    recipientDeviceId: deviceId, recipientPublicKey: publicKey, authorityView: view, assertCurrent() {}, guard: async () => {} })
  const { peerStore } = await import("../peer/peerStore")
  const authority = await peerStore.getWorkspaceAuthority(workspaceId)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-transport-secret" })
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: profile.identity.personId,
    assertActive() {}, notify() {}, handshake: () => undefined, connect: async () => { throw new Error("Offline") } })
  if (!runtime) throw new Error("Workspace runtime unavailable")
  const { revokeWorkspaceDevice } = await import("../peer/workspaceOwnerRevocation")
  const projection = await import("../../runtime/workspaceAuthorityProjection")
  const actualPublish = projection.publishVerifiedWorkspaceAuthorityProjection
  const interrupted = vi.spyOn(projection, "publishVerifiedWorkspaceAuthorityProjection")
    .mockRejectedValueOnce(new Error("Interrupted after authority checkpoint"))
    .mockImplementation(actualPublish)
  const input = { workspaceId, personId: profile.identity.personId, deviceId, profile, assertActive() {} }
  const { BrowserWorkspaceRuntime } = await import("@meta-uber/mesh-workspace")
  const journal = await import("../../runtime/workspaceCommit")
  const conflict = vi.spyOn(journal, "commitWorkspaceAuthority").mockResolvedValue({ matched: false })
  const approvals = await runtime.samePersonApprovals(view, () => {})
  const binding = vi.spyOn(BrowserWorkspaceRuntime.prototype, "samePersonApprovals").mockResolvedValueOnce(approvals)
    .mockResolvedValueOnce(approvals.map(item => ({ ...item, payload: { ...item.payload, accessEpoch: item.payload.accessEpoch + 1 } })))
  try {
    await expect(revokeWorkspaceDevice(input)).rejects.toThrow("Workspace device binding changed")
    expect(conflict).toHaveBeenCalledOnce()
  } finally { binding.mockRestore(); conflict.mockRestore() }
  const receipts = vi.spyOn(BrowserWorkspaceRuntime.prototype, "invitationMembers")
  await expect(revokeWorkspaceDevice(input)).rejects.toThrow("Interrupted after authority checkpoint")
  expect(receipts).toHaveBeenCalledOnce()
  receipts.mockRestore()
  const { readWorkspaceRevisionRecord } = await import("../../storageJournal")
  expect((await readWorkspaceRevisionRecord(workspaceId))?.recoveryPending).toBe(true)
  await revokeWorkspaceDevice(input)
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  const saved = await runtime.currentAuthority()
  expect(saved.deviceRevocations).toHaveLength(1)
  await revokeWorkspaceDevice(input)
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  expect((await runtime.currentAuthority()).deviceRevocations).toEqual(saved.deviceRevocations)
  await expect(revokeWorkspaceDevice({ ...input, personId: "foreign-person" })).rejects.toThrow(/binding/)
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  interrupted.mockRestore()
}, 30_000)
