import { expect, it, vi } from "vitest"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { useTincanban } from "../state"
import type { useDeviceSync } from "../sync/useDeviceSync"
import { loadWorkspaceAccess } from "./workspaceAccessLoader"

const profile = { identity: { personId: "person" }, device: { deviceId: "browser" } }
vi.mock("../domain/identity", () => ({ bootstrapIdentity: async () => profile }))
vi.mock("../stateCausalAdmission", () => ({ waitForWorkspaceAdmission: async () => {} }))
vi.mock("../sync/changeAuthorization", () => ({
  effectiveWorkspaceOwner: async () => "person",
  workspaceRole: async () => "owner",
  workspaceWritesBlocked: async () => false,
}))

it("Given several boards, when permissions are checked, then show active access first and open one background board at a time", async () => {
  const doc = { id: "active", title: "Active", ownerPersonId: "person" } as WorkspaceDocumentV2
  let releaseFirst!: () => void
  const firstInProgress = new Promise<void>(resolve => { releaseFirst = resolve })
  const getWorkspaceRole = vi.fn(async (id: string) => {
    if (id === "first") { await firstInProgress; return "editor" }
    if (id === "broken") throw new Error("Saved board unavailable")
    return "owner"
  })
  const app = {
    activeWorkspace: doc, getActiveDoc: () => doc, getCurrentProfile: () => profile, getWorkspaceRole,
    availableWorkspaces: { value: [doc, { id: "first", title: "First" }, { id: "broken", title: "Broken" }, { id: "last", title: "Last" }] },
  } as unknown as ReturnType<typeof useTincanban>
  const sync = { isWorkspaceAccessRevoked: () => false } as unknown as ReturnType<typeof useDeviceSync>
  const onActive = vi.fn()
  const completed = loadWorkspaceAccess(app, doc, sync, { includeOthers: true, onActive, cancelled: () => false })
  try {
    await vi.waitFor(() => expect(getWorkspaceRole).toHaveBeenCalled())
    expect(onActive).toHaveBeenCalledWith({ role: "owner", ownerId: "person", access: { active: { role: "owner", blocked: false } } })
    expect(getWorkspaceRole.mock.calls).toEqual([["first"]])
  } finally { releaseFirst() }
  await expect(completed).resolves.toMatchObject({ access: {
    active: { role: "owner", blocked: false }, first: { role: "editor", blocked: false },
    broken: { role: "visitor", blocked: true, error: expect.stringContaining("Saved board unavailable") },
    last: { role: "owner", blocked: false },
  } })
})
