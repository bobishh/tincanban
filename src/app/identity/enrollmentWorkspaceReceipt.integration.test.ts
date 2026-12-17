import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { ref } from "vue"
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
import { createDeviceSyncController } from "../peer/deviceSyncController"
import { peerStore } from "../peer/peerStore"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given an admitted owner board and signed second device, when enrollment retries, then one non-secret checkpoint receipt survives and rejects a different device", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const profile = await bootstrapIdentity("Receipt owner")
  await hydrate()
  const app = useTincanban(), workspaceId = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Receipt board" })
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
  const deviceId = await publicKeyId(publicKey)
  const certificate = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey!, profile.device.deviceId,
    profile.identity.personId, deviceId, publicKey, await certHashDefault(profile.certificate))
  const root = await defaultStorage.loadPersonalRoot()
  if (!root) throw new Error("Identity root unavailable")
  const view = await createIdentityAuthorityView(profile.identity, { certificates: [profile.certificate, certificate], revocations: [] },
    await rootIdentityProfileState(root))
  await mergeIdentityAuthorityView(view)
  const invite = createDeviceEnrollmentInvite("receipt-endpoint", "private-secret", profile)
  const input = { workspaceId, genesisOwner: profile.identity.personId, invite, profile, recipientDeviceId: deviceId,
    recipientPublicKey: publicKey, authorityView: view, assertCurrent: () => {}, guard: async () => {} }
  await recordEnrollmentWorkspaceReceipt(input)
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  await recordEnrollmentWorkspaceReceipt(input)
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: profile.identity.personId,
    assertActive: () => {}, notify: () => {}, handshake: () => undefined, connect: async () => { throw new Error("No network") } })
  if (!runtime) throw new Error("Workspace runtime unavailable")
  const receipts = await runtime.samePersonApprovals(view, () => {})
  expect(receipts).toHaveLength(1)
  expect(receipts[0]!.payload).toMatchObject({ workspaceId, recipientDeviceId: deviceId, donorDeviceId: profile.device.deviceId })
  expect(JSON.stringify(receipts)).not.toContain(invite.secret)
  await expect(recordEnrollmentWorkspaceReceipt({ ...input, recipientDeviceId: profile.device.deviceId,
    recipientPublicKey: profile.device.publicKey })).rejects.toThrow()
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  const authority = await peerStore.getWorkspaceAuthority(workspaceId)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "local-test-secret" })
  const controller = createDeviceSyncController({ origin: () => "http://localhost", activeWorkspaceId: () => workspaceId,
    availableWorkspaces: ref([{ id: workspaceId, title: "Receipt board" }]) })
  const writes = vi.spyOn(IDBObjectStore.prototype, "put")
  try {
    expect(await controller.admittedDevices(workspaceId, profile.identity.personId)).toContainEqual({ person: profile.identity.personId, device: deviceId })
    expect(writes).not.toHaveBeenCalled()
  } finally { writes.mockRestore() }
  expect(await controller.removableDeviceWorkspaces(profile.identity.personId, deviceId)).toEqual([{ id: workspaceId, title: "Receipt board" }])
  await controller.removeDevice(profile.identity.personId, deviceId, [workspaceId])
  expect(await controller.admittedDevices(workspaceId, profile.identity.personId)).not.toContainEqual({ person: profile.identity.personId, device: deviceId })
})
