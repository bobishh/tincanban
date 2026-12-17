import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { defaultStorage } from "../../storage"
import { peerStore } from "./peerStore"
import { adoptPeerAccessNotice, revokeWorkspaceDevice, revokeWorkspaceParticipant } from "./workspaceOwnerRevocation"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await (await import("../../crdt")).initializeAutomerge()
})

it("Given an invalid access notice, when received, then reject before changing workspace authority", async () => {
  await expect(adoptPeerAccessNotice({ workspaceId: "board", profile: {} as never, notice: { revocations: "invalid" }, assertActive() {} }))
    .rejects.toThrow(/notice/i)
})

it("Given an unknown device, when removing it, then reject before changing authority", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const profile = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspaceId = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Device scope" })
  const authority = await peerStore.getWorkspaceAuthority(workspaceId)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-secret" })
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  await expect(revokeWorkspaceDevice({ workspaceId, personId: "member", deviceId: "unknown", profile, assertActive() {} }))
    .rejects.toThrow(/device/i)
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
})

it("Given an owner or absent member, when asked to revoke, then reject before any authority write", async () => {
  const profile = { identity: { personId: "owner" } } as never
  const runtime = { invitationMembers: async () => [] } as never
  await expect(revokeWorkspaceParticipant({ workspaceId: "board", personId: "owner", profile, runtime, assertActive() {} }))
    .rejects.toThrow(/owner/i)
  await expect(revokeWorkspaceParticipant({ workspaceId: "board", personId: "removed", profile, runtime, assertActive() {} }))
    .rejects.toThrow(/already removed/i)
})
