import type { createArchivedWorkspaceHistory } from "./workspaceArchivedEngine"
import { workspaceEditorHeads } from "../workspaceEditorDocument"
import { onScopeDispose, ref, shallowRef, watch } from "vue"
import type { AppBoardContext } from "./useAppBoard"
import type { HistoryEntry } from "../domain/history"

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
      const { readStoredItemHistory } = await import("../runtime/workspaceDocumentWorkerClient")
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

export function useArchivedItemHistory(context: Pick<AppBoardContext, "tincanban" | "selectedItemId" | "readArchiveObject">) {
  const current = useCurrentItemHistory(context)
  const archivedItemHistory = shallowRef<HistoryEntry[]>([])
  const archivedHistoryLoading = ref(false), archivedHistoryError = ref(""), archivedHistoryNotice = ref("")
  const archivedHistoryHasMore = ref(true)
  let generation = 0
  let session: Awaited<ReturnType<typeof createArchivedWorkspaceHistory>> | undefined
  const retire = () => {
    generation++
    session?.dispose(); session = undefined
    archivedItemHistory.value = []; archivedHistoryLoading.value = false
    archivedHistoryError.value = ""; archivedHistoryNotice.value = ""; archivedHistoryHasMore.value = true
  }
  watch([() => context.tincanban.activeWorkspace.id, context.selectedItemId], retire, { flush: "sync" })
  onScopeDispose(retire)
  async function loadEarlierItemHistory() {
    const entityId = context.selectedItemId.value, workspaceId = context.tincanban.activeWorkspace.id
    if (!entityId || archivedHistoryLoading.value || !archivedHistoryHasMore.value) return
    const captured = generation
    archivedHistoryLoading.value = true; archivedHistoryError.value = ""; archivedHistoryNotice.value = ""
    try {
      const created = session ?? await (await import("./workspaceArchivedEngine")).createArchivedWorkspaceHistory(context.tincanban, workspaceId, entityId, context.readArchiveObject)
      if (captured !== generation) { created.dispose(); return }
      session = created
      const page = await created.loadNext()
      if (captured !== generation) return
      archivedItemHistory.value = [...archivedItemHistory.value, ...page.entries]
      archivedHistoryHasMore.value = page.hasMore
      if (!page.entries.length && !page.hasMore) archivedHistoryNotice.value = "No earlier archived versions"
    } catch (error) {
      if (captured !== generation) return
      session?.dispose(); session = undefined; archivedItemHistory.value = []; archivedHistoryHasMore.value = true
      archivedHistoryError.value = error instanceof Error ? error.message : "Could not read archived history"
    } finally { if (captured === generation) archivedHistoryLoading.value = false }
  }
  async function readArchivedItemVersion(hash: string) {
    if (!archivedItemHistory.value.some(entry => entry.hash === hash)) return undefined
    if (!session) throw new Error("Archived version is unavailable")
    return session.readVersion(hash)
  }
  return { ...current, selectedHistoryItemId: context.selectedItemId, archivedItemHistory, archivedHistoryLoading, archivedHistoryError, archivedHistoryNotice,
    archivedHistoryHasMore, loadEarlierItemHistory, readArchivedItemVersion }
}
