import { effectScope } from "vue"
import { expect, it, vi } from "vitest"
import type { WorkspaceSetStore } from "../sync/workspaceSet"
import type * as Authorization from "../sync/changeAuthorization"
import type * as Identity from "../domain/identity"
const mocks = vi.hoisted(() => ({ readBaseline: vi.fn(), withDoc: vi.fn(), readSummary: vi.fn(), exportBytes: vi.fn(), exportRoot: vi.fn(),
  bootstrap: vi.fn(), readAccess: vi.fn(), workspaceOwner: undefined as ((id: string) => Promise<string>) | undefined,
  commitReceivedWorkspace: vi.fn(), validateAuthorizedWorkspace: vi.fn(), store: undefined as WorkspaceSetStore | undefined }))
vi.mock("../domain/identity", async original => ({ ...await original<typeof Identity>(), bootstrapIdentity: mocks.bootstrap }))
vi.mock("../sync/workspaceDocumentWorkerClient", () => ({ readStoredWorkspaceAccess: mocks.readAccess }))
vi.mock("../sync/changeAuthorization", async original => ({ ...await original<typeof Authorization>(),
  exportAuthorizationBundle: mocks.exportBytes, exportDocumentAuthorizationBundle: mocks.exportRoot,
}))
vi.mock("../sync/workspacePeerHistorySourceLoader", () => ({ createLazyWorkspacePeerHistorySource: () => ({
  readHistoryBaseline: mocks.readBaseline, readHistoryBaselineDocument: vi.fn(), readHistoryArchiveObject: vi.fn(),
}) }))
vi.mock("../sync/useDeviceSync", async () => {
  const { ref } = await import("vue")
  return { useDeviceSync: (options: { workspaceStore: WorkspaceSetStore; workspaceOwner(id: string): Promise<string> }) => {
    mocks.store = options.workspaceStore
    mocks.workspaceOwner = options.workspaceOwner
    return { ownershipRevision: ref(0), deliverBoard: vi.fn(), deliverUnknownBoard: vi.fn() }
  } }
})
vi.mock("../state", async () => {
  const { ref } = await import("vue")
  return { useTincanban: () => ({ ready: ref(false), activeWorkspace: { id: "board" }, docVersion: ref(0),
    availableWorkspaces: ref([]), getCurrentProfile: () => null, withWorkspaceDoc: mocks.withDoc, readWorkspaceSummary: mocks.readSummary,
    validateAuthorizedWorkspace: mocks.validateAuthorizedWorkspace, commitReceivedWorkspace: mocks.commitReceivedWorkspace,
    subscribeLocalChanges: () => () => {} }) }
})

it("Given a known scope during typing publication, when authorization is exported, then read current scoped root metadata without decoding the document again", async () => {
  const scope = effectScope(), root = { id: "board", ownerPersonId: "genesis-owner" }, bundle = { version: 1 }
  const summary = { ...root, boardId: "board-entity", heads: ["head"] }
  mocks.readSummary.mockResolvedValue(summary)
  mocks.exportRoot.mockResolvedValue(bundle)
  mocks.exportBytes.mockResolvedValue(bundle)
  mocks.exportRoot.mockClear(); mocks.exportBytes.mockClear(); mocks.withDoc.mockClear()
  try {
    scope.run(() => useAppCore())
    await expect(mocks.store!.readAuthorization!(Uint8Array.of(1), root.id)).resolves.toBe(bundle)
    expect(mocks.readSummary).toHaveBeenCalledWith(root.id)
    expect(mocks.withDoc).not.toHaveBeenCalled()
    expect(mocks.exportRoot).toHaveBeenCalledWith(summary)
    expect(mocks.exportBytes).not.toHaveBeenCalled()
  } finally { scope.stop() }
})

it("Given a scoped document resolves to another board, when authorization is exported, then reject before using its authority", async () => {
  const scope = effectScope()
  mocks.readSummary.mockResolvedValue({ id: "different-board", ownerPersonId: "owner" })
  mocks.exportRoot.mockClear()
  try {
    scope.run(() => useAppCore())
    await expect(mocks.store!.readAuthorization!(Uint8Array.of(1), "requested-board")).rejects.toThrow(/scope|workspace/i)
    expect(mocks.exportRoot).not.toHaveBeenCalled()
  } finally { scope.stop() }
})

it("Given a generic byte-only export caller, when no scope ID is supplied, then preserve the exact-byte export fallback", async () => {
  const scope = effectScope(), bytes = Uint8Array.of(1, 2), bundle = { version: 1 }
  mocks.exportBytes.mockResolvedValue(bundle); mocks.exportBytes.mockClear()
  try {
    scope.run(() => useAppCore())
    await expect(mocks.store!.readAuthorization!(bytes)).resolves.toBe(bundle)
    expect(mocks.exportBytes).toHaveBeenCalledWith(bytes)
  } finally { scope.stop() }
})

it("Given a failed owner lookup during peer synchronization, when the caller retries, then return the verified owner from the worker", async () => {
  const scope = effectScope()
  const profile = { identity: { personId: "person" }, device: { deviceId: "device" }, certificate: {} }
  mocks.bootstrap.mockResolvedValue(profile)
  mocks.withDoc.mockClear()
  mocks.withDoc.mockRejectedValue(new Error("Owner lookup opened the document on the window"))
  mocks.readAccess.mockReset()
  mocks.readAccess.mockRejectedValueOnce(new Error("Workspace document worker stopped"))
    .mockResolvedValueOnce({ role: "editor", ownerPersonId: "current-owner" })
  try {
    scope.run(() => useAppCore())
    await expect(mocks.workspaceOwner!("board")).rejects.toThrow("Workspace document worker stopped")
    await expect(mocks.workspaceOwner!("board")).resolves.toBe("current-owner")
    expect(mocks.readAccess.mock.calls).toEqual([["board", profile], ["board", profile]])
    expect(mocks.withDoc).not.toHaveBeenCalled()
  } finally { scope.stop() }
})
vi.mock("../chat/service", () => ({ configureChat: vi.fn(), exportChat: vi.fn(), receiveChat: vi.fn(), subscribeChat: () => () => {} }))
vi.mock("../chat/useWorkspaceChat", () => ({ useWorkspaceChat: () => ({}) }))
vi.mock("../sync/useBlindReplication", () => ({ useBlindReplication: () => ({ syncWorkspace: vi.fn(), syncNow: vi.fn(), boardFreshness: { value: { phase: "unknown" } } }) }))
vi.mock("./useAppMesh", () => ({ useAppMesh: () => ({}) }))
vi.mock("./useIdentityProfileRecovery", () => ({ useIdentityProfileRecovery: () => ({}) }))
vi.mock("../attachments", () => ({ configureAttachmentFetcher: vi.fn(), readStoredAttachment: vi.fn(), writeStoredAttachment: vi.fn() }))
import { useAppCore } from "./useAppCore"

it("Given an ordinary live packet, when the app store receives it, then one admission-and-commit runs and validation stays a separate no-write call", async () => {
  const scope = effectScope()
  const bytes = Uint8Array.of(1, 2)
  const authorization = { version: 1 }
  mocks.commitReceivedWorkspace.mockResolvedValue({ phase: "committed" })
  mocks.commitReceivedWorkspace.mockClear()
  mocks.validateAuthorizedWorkspace.mockClear()
  try {
    scope.run(() => useAppCore())
    const ensureCurrent = async () => {}
    await mocks.store!.commitReceivedWorkspace!("board", bytes, authorization, undefined, ensureCurrent)
    expect(mocks.commitReceivedWorkspace).toHaveBeenCalledWith("board", bytes, authorization, undefined, undefined, ensureCurrent)
    expect(mocks.validateAuthorizedWorkspace).not.toHaveBeenCalled()
  } finally { scope.stop() }
})

it("Given two archived generations, when approved enrollment requests the exact predecessor through the app store, then preserve its baseline selector", async () => {
  const scope = effectScope(), ancestorId = "A".repeat(43), ancestor = { baselineId: ancestorId }
  mocks.readBaseline.mockResolvedValue(ancestor)
  try {
    scope.run(() => useAppCore())
    await expect(mocks.store!.readHistoryBaseline!("board", ancestorId)).resolves.toEqual(ancestor)
    expect(mocks.readBaseline).toHaveBeenCalledWith("board", ancestorId)
  } finally { scope.stop() }
})
