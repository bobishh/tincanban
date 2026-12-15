import { effectScope } from "vue"
import { expect, it, vi } from "vitest"
import type { WorkspaceSetStore } from "../sync/workspaceSet"
import type * as Authorization from "../sync/changeAuthorization"
const mocks = vi.hoisted(() => ({ readBaseline: vi.fn(), withDoc: vi.fn(), readSummary: vi.fn(), exportBytes: vi.fn(), exportRoot: vi.fn(),
  readOwner: vi.fn(), readAccess: vi.fn(), workspaceOwner: undefined as ((id: string) => Promise<string>) | undefined,
  validateAuthorizedWorkspace: vi.fn(), store: undefined as WorkspaceSetStore | undefined,
  localChange: undefined as ((workspaceId?: string) => void) | undefined, syncAllInBackground: vi.fn(), syncNow: vi.fn() }))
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
    validateAuthorizedWorkspace: mocks.validateAuthorizedWorkspace, readWorkspaceOwner: mocks.readOwner,
    subscribeLocalChanges: (listener: (workspaceId?: string) => void) => {
      mocks.localChange = listener
      return () => { mocks.localChange = undefined }
    } }) }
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

it("Given a failed owner lookup during peer synchronization, when the caller retries, then read the current owner without checking the full board role", async () => {
  const scope = effectScope()
  mocks.withDoc.mockClear()
  mocks.withDoc.mockRejectedValue(new Error("Owner lookup opened the document on the window"))
  mocks.readAccess.mockReset().mockRejectedValue(new Error("Owner lookup checked the full board role"))
  mocks.readOwner.mockReset().mockRejectedValueOnce(new Error("Workspace owner unavailable")).mockResolvedValueOnce("current-owner")
  try {
    scope.run(() => useAppCore())
    await expect(mocks.workspaceOwner!("board")).rejects.toThrow("Workspace owner unavailable")
    await expect(mocks.workspaceOwner!("board")).resolves.toBe("current-owner")
    expect(mocks.readOwner.mock.calls).toEqual([["board"], ["board"]])
    expect(mocks.readAccess).not.toHaveBeenCalled()
    expect(mocks.withDoc).not.toHaveBeenCalled()
  } finally { scope.stop() }
})
vi.mock("../chat/service", () => ({ configureChat: vi.fn(), exportChat: vi.fn(), receiveChat: vi.fn(), subscribeChat: () => () => {} }))
vi.mock("../chat/useWorkspaceChat", () => ({ useWorkspaceChat: () => ({}) }))
vi.mock("../sync/useBlindReplication", () => ({ useBlindReplication: () => ({ syncWorkspace: vi.fn(), syncNow: mocks.syncNow,
  syncAllInBackground: mocks.syncAllInBackground, boardFreshness: { value: { phase: "unknown" } } }) }))
vi.mock("./useAppMesh", () => ({ useAppMesh: () => ({}) }))
vi.mock("./useIdentityProfileRecovery", () => ({ useIdentityProfileRecovery: () => ({}) }))
vi.mock("../attachments", () => ({ configureAttachmentFetcher: vi.fn(), readStoredAttachment: vi.fn(), readStoredAttachmentRange: vi.fn(), writeStoredAttachment: vi.fn() }))
import { useAppCore } from "./useAppCore"

it("Given a local change without a board ID, when it triggers Rusty delivery, then leave the user action reservation free", () => {
  const scope = effectScope()
  mocks.syncAllInBackground.mockClear()
  mocks.syncNow.mockClear()
  try {
    scope.run(() => useAppCore())
    mocks.localChange!()
    expect(mocks.syncAllInBackground).toHaveBeenCalledOnce()
    expect(mocks.syncNow).not.toHaveBeenCalled()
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
