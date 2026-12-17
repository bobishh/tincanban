import { effectScope, ref } from "vue"
import { expect, test, vi } from "vitest"
import { useAppMesh } from "./useAppMesh"
vi.mock("./peer/workspaceParticipants", () => ({ readWorkspaceParticipants: async () => [
  { personId: "owner", role: "owner" }, { personId: "editor", role: "editor" },
] }))
test("Given a restored board with no live device links, when Rusty confirms sync and internet later drops, then report each state without inventing devices", async () => {
  const scope = effectScope()
  const input = { activeWorkspace: { id: "restored" }, currentRole: ref("owner"), currentWorkspaceOwnerId: ref("owner"),
    chat: { personId: ref("owner"), displayName: ref("Bo"), members: ref([
      { personId: "owner", name: "Bo" }, { personId: "editor", name: "Ray" }, { personId: "removed", name: "Removed person" },
    ]) },
    sync: { isOpen: ref(true), step: ref("members"), meshPeers: ref([]), localDeviceId: ref("owner-device"), localUserAgent: ref(""),
      meshSuccession: ref([]), isEnabled: ref(true), networkOnline: ref(true),
      isWorkspaceLive: () => false, isWorkspaceAccessRevoked: () => false },
    blindReplication: { configs: ref([]), statuses: ref({}), now: ref(Date.now()) },
  } as unknown as Parameters<typeof useAppMesh>[0]
  try {
    const model = scope.run(() => useAppMesh(input))!
    await vi.waitFor(() => expect(model.meshMembers.value).toContainEqual(expect.objectContaining({
      personId: "editor", name: "Ray", role: "editor", online: false, devices: 0, deviceList: [],
    })))
    expect(model.meshMembers.value.some(person => person.personId === "removed")).toBe(false)
    const rusty = { workspaceId: "restored", origin: "https://rusty.example", scopeId: "one" } as typeof input.blindReplication.configs.value[number]
    input.blindReplication.configs.value = [rusty]
    input.blindReplication.statuses.value = { "https://rusty.example/one": { phase: "synced", lastSyncedAt: input.blindReplication.now.value } }
    expect(model.meshPresence.value).toBe("connected")
    input.sync.networkOnline.value = false
    expect(model.meshPresence.value).toBe("offline")
  } finally { scope.stop() }
})

test("Given issued access is awaiting a device, when delivery completes, then show pending status without an error", async () => {
  const scope = effectScope()
  const renew = vi.fn().mockResolvedValueOnce({ pending: true }).mockResolvedValueOnce({ pending: false })
  const input = { activeWorkspace: { id: "board" }, currentRole: ref("owner"), currentWorkspaceOwnerId: ref("owner"),
    chat: { personId: ref("owner"), displayName: ref("Bo"), members: ref([]) },
    sync: { isOpen: ref(true), step: ref("members"), meshPeers: ref([]), localDeviceId: ref("owner-device"), localUserAgent: ref(""),
      meshSuccession: ref([]), isEnabled: ref(true), networkOnline: ref(true), renewPeerAccess: renew,
      isWorkspaceLive: () => true, isWorkspaceAccessRevoked: () => false },
    blindReplication: { configs: ref([]), statuses: ref({}), now: ref(Date.now()) },
  } as unknown as Parameters<typeof useAppMesh>[0]
  try {
    const model = scope.run(() => useAppMesh(input))!
    await model.renewWorkspacePeerAccess("editor")
    expect(model.peerAccessError.value).toBe("")
    expect(model.peerAccessStatus.value).toMatch(/pending/i)
    await model.renewWorkspacePeerAccess("editor")
    expect(model.peerAccessError.value).toBe("")
    expect(model.peerAccessStatus.value).toMatch(/delivered/i)
  } finally { scope.stop() }
})

test("Given a guest invitation, when opening members later, then look up offline devices only on that screen", async () => {
  const scope = effectScope()
  const input = { activeWorkspace: { id: "board" }, currentRole: ref("owner"), currentWorkspaceOwnerId: ref("owner"),
    chat: { personId: ref("owner"), displayName: ref("Bo"), members: ref([{ personId: "editor", name: "Ray" }]) },
    sync: { isOpen: ref(true), step: ref("workspace-guest"), meshPeers: ref([]), localDeviceId: ref("owner-device"), localUserAgent: ref(""),
      meshSuccession: ref([]), isEnabled: ref(true), networkOnline: ref(true),
      admittedDevices: vi.fn(async (_workspace: string, person: string) => person === "editor" ? [{ person: "editor", device: "offline-device" }] : []),
      isWorkspaceLive: () => true, isWorkspaceAccessRevoked: () => false },
    blindReplication: { configs: ref([]), statuses: ref({}), now: ref(Date.now()) },
  } as unknown as Parameters<typeof useAppMesh>[0]
  try {
    const model = scope.run(() => useAppMesh(input))!
    await vi.dynamicImportSettled()
    expect(input.sync.admittedDevices).not.toHaveBeenCalled()
    input.sync.step.value = "members"
    await vi.waitFor(() => expect(model.meshMembers.value).toContainEqual(expect.objectContaining({ personId: "editor",
      devices: 1, onlineDevices: 0, deviceList: [expect.objectContaining({ deviceId: "offline-device", online: false })] })))
  } finally { scope.stop() }
})
