import { workspaceEditorHeads } from "../workspaceEditorDocument"
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue"
import type { AppBoardContext } from "./useAppBoard"
import type { HistoryEntry } from "../domain/history"
import type { createWorkspaceArchivedHistorySession } from "./workspaceArchivedHistory"

type Session = Awaited<ReturnType<typeof createWorkspaceArchivedHistorySession>>

/** Explicit, paged archive browsing; selection changes invalidate every outstanding read. */
export function useArchivedItemHistory(core: Pick<AppBoardContext, "tincanban" | "selectedItemId" | "sync">) {
  const selectedHistoryItemId = computed(() => core.selectedItemId.value)
  const archivedItemHistory = shallowRef<HistoryEntry[]>([])
  const archivedHistoryLoading = ref(false), archivedHistoryError = ref(""), archivedHistoryNotice = ref("")
  const archivedHistoryHasMore = ref(true)
  let generation = 0, session: Promise<Session> | undefined
  const releaseSession = () => {
    const previous = session
    session = undefined
    void previous?.then(value => value.dispose(), () => {})
  }
  const reset = () => {
    generation++
    releaseSession()
    archivedItemHistory.value = []; archivedHistoryLoading.value = false; archivedHistoryHasMore.value = true
    archivedHistoryError.value = ""; archivedHistoryNotice.value = ""
  }
  watch([() => core.tincanban.activeWorkspace.id, selectedHistoryItemId], reset, { flush: "sync" })
  onScopeDispose(reset)
  const currentSession = () => {
    const itemId = selectedHistoryItemId.value, workspaceId = core.tincanban.activeWorkspace.id, captured = generation
    if (!itemId) throw new Error("Select an item before reading its history")
    const ensureSelected = () => {
      if (generation !== captured || selectedHistoryItemId.value !== itemId || core.tincanban.activeWorkspace.id !== workspaceId) {
        throw new Error("History selection changed")
      }
    }
    return session ??= import("./workspaceArchivedHistory").then(module => {
      ensureSelected()
      return module.createWorkspaceArchivedHistorySession(core.tincanban, workspaceId, itemId, ensureSelected,
        core.sync?.fetchHistoryObject, core.sync?.fetchHistoryBaseline, core.sync?.fetchHistoryDocument)
    }).catch(error => { if (captured === generation) session = undefined; throw error })
  }
  const loadEarlierItemHistory = async () => {
    if (archivedHistoryLoading.value || !archivedHistoryHasMore.value) return
    const captured = generation
    archivedHistoryLoading.value = true; archivedHistoryError.value = ""; archivedHistoryNotice.value = ""
    try {
      const page = await (await currentSession()).loadNext()
      if (captured !== generation) return
      archivedItemHistory.value = [...archivedItemHistory.value, ...page.entries]
      archivedHistoryHasMore.value = page.hasMore
      if (!page.entries.length && !page.hasMore) archivedHistoryNotice.value = "No earlier archived versions"
    } catch (error) {
      if (captured !== generation) return
      archivedHistoryError.value = error instanceof Error ? error.message : "Could not read earlier history"
      if (archivedHistoryError.value === "Workspace signing authority changed") archivedItemHistory.value = []
      if (!archivedItemHistory.value.length) releaseSession()
    } finally { if (captured === generation) archivedHistoryLoading.value = false }
  }
  const readArchivedItemVersion = async (hash: string) => {
    if (!archivedItemHistory.value.some(entry => entry.hash === hash)) return undefined
    return (await currentSession()).readVersion(hash)
  }
  return { selectedHistoryItemId, archivedItemHistory, archivedHistoryLoading, archivedHistoryError, archivedHistoryNotice,
    archivedHistoryHasMore, loadEarlierItemHistory, readArchivedItemVersion, ...useCurrentItemHistory(core) }
}

function useCurrentItemHistory({ tincanban, selectedItemId }: Pick<AppBoardContext, "tincanban" | "selectedItemId">) {
  const visible = ref(false)
  const currentItemHistory = shallowRef<HistoryEntry[]>([])
  const currentHistoryLoading = ref(false)
  const currentHistoryError = ref("")
  const workspaceId = () => tincanban.activeWorkspace.id
  const version = () => tincanban.docVersion.value
  watch([workspaceId, selectedItemId], () => {
    visible.value = false
    currentItemHistory.value = []
  }, { flush: "sync" })
  watch([visible, version], async ([open], _previous, onCleanup) => {
    currentHistoryLoading.value = false
    currentHistoryError.value = ""
    const entityId = selectedItemId.value
    const doc = open && entityId ? tincanban.getActiveDoc() : null
    if (!doc || !entityId || doc.id !== workspaceId()) return
    let current = true
    onCleanup(() => { current = false })
    currentHistoryLoading.value = true
    try {
      const heads = workspaceEditorHeads(doc).sort()
      const { readStoredItemHistory } = await import("../sync/workspaceDocumentWorkerClient")
      if (!current) return
      const entries = await readStoredItemHistory(workspaceId(), entityId, heads)
      if (!current) return
      if (!entries) throw new Error("Stored history changed")
      currentItemHistory.value = entries
    } catch {
      if (current) currentHistoryError.value = "Could not read current history"
    } finally { if (current) currentHistoryLoading.value = false }
  })
  return { currentItemHistory, currentHistoryLoading, currentHistoryError,
    setCurrentHistoryVisible: (open: boolean) => { visible.value = open } }
}
