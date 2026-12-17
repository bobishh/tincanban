import { effectScope } from "vue"
import { expect, it, vi } from "vitest"
import type { WorkspaceSyncStore } from "./peer/workspaceSyncStore"
const mocks = vi.hoisted(() => ({ withDoc: vi.fn(), readSummary: vi.fn(),
  readOwner: vi.fn(), readAccess: vi.fn(), workspaceOwner: undefined as ((id: string) => Promise<string>) | undefined,
  validateAuthorizedWorkspace: vi.fn(), store: undefined as WorkspaceSyncStore | undefined,
  localChange: undefined as ((workspaceId?: string) => void) | undefined, syncAllInBackground: vi.fn(), syncNow: vi.fn() }))
vi.mock("../runtime/workspaceDocumentWorkerClient", () => ({ readStoredWorkspaceAccess: mocks.readAccess }))
vi.mock("./peer/useDeviceSync", async () => {
  const { ref } = await import("vue")
  return { useDeviceSync: (options: { workspaceStore: WorkspaceSyncStore; workspaceOwner(id: string): Promise<string> }) => {
    mocks.store = options.workspaceStore
    mocks.workspaceOwner = options.workspaceOwner
    return { ownershipRevision: ref(0), deliverBoard: vi.fn(), deliverUnknownBoard: vi.fn(), deliverChat: vi.fn() }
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
vi.mock("../chat/service", () => ({ configureChat: vi.fn(), exportChat: vi.fn(), exportPeerChat: vi.fn(), receiveChat: vi.fn(), subscribeChat: () => () => {}, subscribeChatContent: () => () => {} }))
vi.mock("../chat/useWorkspaceChat", () => ({ useWorkspaceChat: () => ({}) }))
vi.mock("./rusty/useBlindReplication", () => ({ useBlindReplication: () => ({ syncWorkspace: vi.fn(), syncNow: mocks.syncNow,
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
