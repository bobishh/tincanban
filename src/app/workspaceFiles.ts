import type { WorkspaceExportProgress } from "../domain/workspaceBundle"
import type { useAppCore } from "./useAppCore"

export type { WorkspaceExportProgress } from "../domain/workspaceBundle"

export async function exportActiveWorkspace(core: ReturnType<typeof useAppCore>) {
  const doc = core.tincanban.getActiveDoc()
  if (!doc) {
    core.notice.value = "Export unavailable: the current board is not ready"
    return
  }
  const { exportWorkspaceBundleInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
  const { bytes, title, missingAttachmentCount: missing } = await exportWorkspaceBundleInWorker(doc.id)
  downloadBundle(bytes, title)
  core.notice.value = `tincanban bundle exported; ${missing} attachment${missing === 1 ? "" : "s"} unavailable in the file`
}

export async function exportAllAvailableWorkspaces(core: ReturnType<typeof useAppCore>,
  onProgress?: (progress: WorkspaceExportProgress) => void): Promise<void> {
  const { exportAllWorkspaceBundlesInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
  const personId = core.tincanban.getCurrentProfile()?.identity.personId
  if (!personId) throw new Error("Identity is unavailable for board export")
  const result = await exportAllWorkspaceBundlesInWorker(personId, onProgress)
  if (core.tincanban.getCurrentProfile()?.identity.personId !== personId) throw new Error("Identity changed during board export")
  downloadArchive(result.bytes, `tincanban-boards-${new Date().toISOString().slice(0, 10)}.zip`, "application/zip")
  core.notice.value = `Exported ${result.workspaceCount} local board${result.workspaceCount === 1 ? "" : "s"}; ${result.missingAttachmentCount} attachment${result.missingAttachmentCount === 1 ? " was" : "s were"} unavailable`
}

function downloadBundle(bytes: Uint8Array, title: string) {
  const filename = `${title.toLowerCase().replace(/\s+/g, "-")}-${new Date().toISOString().slice(0, 10)}.tincanban`
  downloadArchive(bytes, filename, "application/vnd.tincanban+zip")
}

function downloadArchive(bytes: Uint8Array, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2_000)
}

export async function importWorkspaceFile(core: ReturnType<typeof useAppCore>, event: Event, state: { busy: boolean; error: string }) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ""
  if (!file || state.busy) return
  state.busy = true
  state.error = ""
  try {
    const { importWorkspaceBundleInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
    const result = await importWorkspaceBundleInWorker(file)
    await core.tincanban.importWorkspaceAsNew(result.importedDocument)
    let syncError: string | undefined
    try { await core.sync.addOwnerWorkspace() }
    catch (error) { syncError = messageFrom(error) }
    const attachmentNotice = result.missingAttachments
      ? `${result.missingAttachments} attachment${result.missingAttachments === 1 ? "" : "s"} unavailable in the file`
      : "all attachments available"
    const automationNotice = result.omittedAutomations
      ? `${result.omittedAutomations} source-approved automation${result.omittedAutomations === 1 ? "" : "s"} omitted because approvals do not transfer to the imported board`
      : ""
    const details = [attachmentNotice, automationNotice].filter(Boolean).join("; ")
    core.notice.value = syncError
      ? `Imported as a new board; ${details}; sync setup failed: ${syncError}`
      : `Imported as a new board; ${details}`
    core.showWorkspaces.value = false
  } catch (error) { state.error = error instanceof Error ? error.message : "tincanban bundle import failed" }
  finally { state.busy = false }
}

function messageFrom(error: unknown) {
  return error instanceof Error ? error.message : "try again"
}

export async function saveWorkspaceTemplate(core: ReturnType<typeof useAppCore>, payload: { id?: string; newId?: string; name: string; markdown: string }) {
    const id = payload.id ?? payload.newId ?? crypto.randomUUID()
    if (payload.id || core.tincanban.workspace.templates.some(template => template.id === id)) await core.tincanban.updateTemplateAsync(id, { name: payload.name, markdown: payload.markdown })
    else await core.tincanban.createTemplateAsync({ id, name: payload.name, markdown: payload.markdown })
    return id
}
