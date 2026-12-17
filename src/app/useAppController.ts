import { onBeforeUnmount, onMounted, watch } from "vue"
import { hydratePreparedState, prepareLocalState, refreshAvailableWorkspaces } from "../statePersistence"
import { initializeAutomerge } from "../crdt"
import { sendChatMessage } from "../chat/service"
import { runAppStartup, startupFailureDetail, startupFailureMessage } from "./startup"
import { useAppActions } from "./useAppActions"
import { useAppBoard, type AppBoardContext } from "./useAppBoard"
import { useAppCore } from "./useAppCore"
import { useMeshFavicon } from "../ui/useMeshFavicon"
import { useWorkspaceWindowSelection } from "./useWorkspaceWindowSelection"
import { diagnoseStartupStep } from "../diagnostics/startupDiagnostics"

export function useAppController() {
  const core = useAppCore()
  useWorkspaceWindowSelection(() => core.tincanban.activeWorkspace.id, core)
  useMeshFavicon(core.meshPresence, core.confirmedRole)
  const board = useAppBoard(boardContext(core))
  const actions = useAppActions(core, board)
  useAppLifecycle(core, board, actions)
  return {
    workspace: core.tincanban,
    ui: appUi(core),
    board,
    actions,
    collaboration: appCollaboration(core),
  }
}

function boardContext(core: ReturnType<typeof useAppCore>): AppBoardContext {
  const {
    tincanban, search, filters, isEditingBoard, itemFormParentId,
    boardRef, movedItemId, movedColumnId, onlineWorkspaceDevices, canEditItems, canEditBoard,
    notice, archiveUndo, boardRenderKey, selectedItemId, editingItemId, itemToMove,
    detailDialog, quickNoteDraft, quickNoteError,
  } = core
  return {
    readArchiveObject: core.sync.readArchiveObject,
    tincanban, search, filters, isEditingBoard, itemFormParentId,
    boardRef, movedItemId, movedColumnId, onlineWorkspaceDevices, canEditItems, canEditBoard,
    notice, archiveUndo, boardRenderKey, selectedItemId, editingItemId, itemToMove,
    detailDialog, quickNoteDraft, quickNoteError,
  }
}

function appUi(core: ReturnType<typeof useAppCore>) {
  const {
    detailDialog, importInput, search, filters, notice, archiveUndo, undoSaving,
    archiveError, historyRestoreSaving, historyRestoreError, historyRestoreNotice, isArchiveOpen,
    showWorkspaces, boardEditor, isEditingBoard,
    newBoardColumnTitle, boardRef, boardRenderKey, movedItemId, movedColumnId,
    showItemForm, itemFormError, savingItem, editingColumn,
    selectedItemId, editingItemId, itemToMove, showMoveDialog, storageError, quickNoteDraft,
    quickNoteSaving, quickNoteError, hasExperimentalMcp, showMobileMenu, menuButtonRef,
    startupError,
  } = core
  return { state: {
    detailDialog, importInput, search, filters, notice, archiveUndo, undoSaving,
    archiveError, historyRestoreSaving, historyRestoreError, historyRestoreNotice, isArchiveOpen,
    showWorkspaces, boardEditor, isEditingBoard,
    newBoardColumnTitle, boardRef, boardRenderKey, movedItemId, movedColumnId,
    showItemForm, itemFormError, savingItem, editingColumn,
    selectedItemId, editingItemId, itemToMove, showMoveDialog, storageError, quickNoteDraft,
    quickNoteSaving, quickNoteError, hasExperimentalMcp, showMobileMenu, menuButtonRef,
    startupError,
  }, controls: { toggleMobileMenu: core.toggleMobileMenu, closeMobileMenu: core.closeMobileMenu } }
}

function appCollaboration(core: ReturnType<typeof useAppCore>) {
  const {
    sync, chat, confirmedRole, currentRole, workspaceAccessErrors, workspaceRoleStatus, keeperOwnedWorkspaces, currentWorkspaceOwnerId, canEditItems, canEditBoard, canManageAccess,
    canImportWorkspace, canRenameWorkspace, devicePresence, meshPresence, meshPresenceLabel,
    meshMembers, activeSuccession, canClaimSuccession,
    transferringOwnership, leavingMesh, revokingPeer, peerAccessError, peerAccessStatus,
    transferWorkspaceOwnership, leaveWorkspaceMesh,
    setWorkspaceSuccessor, voteForWorkspaceSuccessor, claimWorkspaceSuccession,
    revokeWorkspacePeer, promoteWorkspacePeer, renewWorkspacePeerAccess,
  } = core
  return {
    device: { sync, chat, blindReplication: core.blindReplication, boardFreshness: core.boardFreshness, profileRecovery: core.profileRecovery },
    permissions: { confirmedRole, currentRole, workspaceAccessErrors, workspaceRoleStatus, keeperOwnedWorkspaces, currentWorkspaceOwnerId, canEditItems, canEditBoard, canManageAccess, canImportWorkspace, canRenameWorkspace },
    mesh: {
      devicePresence, meshPresence, meshPresenceLabel, meshMembers,
      activeSuccession, canClaimSuccession, transferringOwnership, leavingMesh,
      revokingPeer, peerAccessError, peerAccessStatus, transferWorkspaceOwnership,
      leaveWorkspaceMesh, setWorkspaceSuccessor, voteForWorkspaceSuccessor,
      claimWorkspaceSuccession, revokeWorkspacePeer, promoteWorkspacePeer, renewWorkspacePeerAccess,
    },
  }
}

function useAppLifecycle(core: ReturnType<typeof useAppCore>, board: ReturnType<typeof useAppBoard>, actions: ReturnType<typeof useAppActions>) {
  let unmounted = false
  let releaseDocumentWorker: (() => void) | undefined
  async function prepareAdmission() {
    const { keepWorkspaceDocumentWorkerReady, warmWorkspaceDocumentWorker } = await import("../runtime/workspaceDocumentWorkerClient")
    if (unmounted) return
    releaseDocumentWorker = keepWorkspaceDocumentWorkerReady(() => core.tincanban.activeWorkspace.id)
    await warmWorkspaceDocumentWorker()
  }
  onMounted(async () => {
    const startup = await runAppStartup({
      loadRuntime: async diagnosticContext => {
        await Promise.all([
          diagnoseStartupStep("automerge-wasm", initializeAutomerge, {}, diagnosticContext),
          diagnoseStartupStep("policy-wasm", async () => (await import("../iroh")).initializePolicyBrowserRuntime(), {}, diagnosticContext),
        ])
        if (navigator.onLine) void import("./identity/identityWorkspaceRouteRecovery")
          .then(({ warmIdentityWorkspaceRoutes }) => warmIdentityWorkspaceRoutes()).catch(() => {})
        // Permission requests await the worker themselves. Saved content can
        // paint while its runtime starts.
        if (navigator.onLine) void diagnoseStartupStep("admission-worker-init", prepareAdmission, {}, diagnosticContext).catch(() => {})
        else void prepareAdmission().catch(() => {})
      },
      prepareLocalState,
      openPairing: async () => {
        // Only a pairing fragment can reopen a saved invitation before hydration.
        if (window.location.hash) await refreshAvailableWorkspaces()
        return core.sync.joinFromLocation(window.location.href)
      },
      hydrate: diagnosticContext => hydratePreparedState(undefined, diagnosticContext),
      setupLocalBoard: async () => {
        await board.setupBoardDrag()
        void registerWebMcpForApp(core, actions)
      },
      startSync: async () => {
        await core.sync.startWorkspaceConnection()
      },
    })
    if (startup.status === "fatal") {
      core.startupError.value = {
        stage: startup.stage,
        message: startupFailureMessage(startup.stage),
        detail: startupFailureDetail(startup.error),
      }
    } else if (startup.syncError) {
      core.sync.error.value = "Sync could not start. Your local board is still available."
    }
  })
  watchBoardDrag(core, board)
  const noticeTimer = watchNotice(core)
  watchWorkspaceReset(core)
  watchVisibleColumns(core, board)
  onBeforeUnmount(() => {
    unmounted = true
    releaseDocumentWorker?.()
    void core.sync.shutdown()
    board.destroyBoardDrag()
    board.clearHighlightTimer()
    noticeTimer.clear()
  })
}

async function registerWebMcpForApp(core: ReturnType<typeof useAppCore>, actions: ReturnType<typeof useAppActions>) {
  const { registerWebMcp } = await import("../webmcp")
  const unregister = await registerWebMcp({
    getActiveDoc: core.tincanban.getActiveDoc,
    executeCommandAsync: core.tincanban.executeCommandAsync,
    createWorkspaceAsync: actions.createAndSyncWorkspace,
    switchWorkspaceAsync: core.tincanban.switchWorkspace,
    availableWorkspaces: core.tincanban.availableWorkspaces,
    activeWorkspace: core.tincanban.activeWorkspace,
    placementIssues: core.tincanban.placementIssues,
    sendChatMessage: async body => { await sendChatMessage(core.tincanban.activeWorkspace.id, body) },
  })
  core.hasExperimentalMcp.value = Boolean(unregister)
}

function watchBoardDrag(core: ReturnType<typeof useAppCore>, board: ReturnType<typeof useAppBoard>) {
  watch([
    () => core.tincanban.ready.value, () => core.tincanban.activeWorkspace.id, () => core.isEditingBoard.value, () => core.canEditItems.value,
    () => core.canEditBoard.value, () => core.isArchiveOpen.value, () => core.boardRenderKey.value,
    () => board.visibleColumns.value.map(column => `${column.id}:${board.itemsForColumn(column).map(item => item.id).join(",")}`).join("|"),
  ], () => { void board.setupBoardDrag() }, { flush: "post" })
}

function watchNotice(core: ReturnType<typeof useAppCore>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(core.notice, message => {
    if (timer) clearTimeout(timer)
    const hasUndo = core.archiveUndo.value && (message === "Item archived" || message.startsWith("Restore failed"))
    if (message && !hasUndo) timer = setTimeout(() => { core.notice.value = "" }, 4_000)
  })
  return { clear: () => { if (timer) clearTimeout(timer) } }
}

function watchWorkspaceReset(core: ReturnType<typeof useAppCore>) {
  watch(() => core.tincanban.activeWorkspace.id, () => {
    core.isEditingBoard.value = false
    core.editingColumn.value = null
    core.boardEditor.value = null
    core.showItemForm.value = false
    core.filters.value = { columnId: "", fieldValues: {}, numberRanges: {}, dateRanges: {} }
    core.search.value = ""
    core.archiveUndo.value = null
    core.archiveError.value = ""
    core.historyRestoreError.value = ""
    core.historyRestoreNotice.value = ""
  })
}

function watchVisibleColumns(core: ReturnType<typeof useAppCore>, board: ReturnType<typeof useAppBoard>) {
  watch(() => board.visibleColumns.value.map(column => column.id).join("|"), () => {
    board.resetBoardScroll()
  }, { flush: "post" })
}
