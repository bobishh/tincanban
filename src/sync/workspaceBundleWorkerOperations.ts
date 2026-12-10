import { free, toJS } from "@automerge/automerge/slim"
import { blobDescriptor, readStoredAttachment, writeStoredAttachment } from "../attachments"
import { hasEntityKind, type FileReference } from "../domain/model"
import { buildWorkspaceBundle, createAllWorkspaceArchive, readWorkspaceBundleV2,
  type WorkspaceExportProgress, type WorkspaceExportSummary } from "../domain/workspaceBundle"
import { initializePolicyBrowserRuntime } from "../iroh"
import { defaultStorage } from "../storage"
import { WorkspaceUnavailableError } from "../workspaceAvailability"

export type WorkspaceBundleExportRequest = { kind: "workspace-bundle-export" } & (
  { mode: "single"; workspaceId: string } |
  { mode: "all"; available: readonly WorkspaceExportSummary[]; archived: readonly WorkspaceExportSummary[] }
)

async function readWorkspace(id: string) {
  const saved = await defaultStorage.loadWorkspaceDoc(id)
  if (!saved) throw new WorkspaceUnavailableError()
  return saved.doc
}

function readAttachment(reference: FileReference) {
  const descriptor = blobDescriptor(reference)
  return descriptor ? readStoredAttachment(descriptor) : Promise.resolve(undefined)
}

export async function exportStoredWorkspaceBundles(request: WorkspaceBundleExportRequest,
  onProgress: (progress: WorkspaceExportProgress) => void) {
  await initializePolicyBrowserRuntime()
  if (request.mode === "all") {
    return createAllWorkspaceArchive({ available: request.available, archived: request.archived, readWorkspaceDoc: readWorkspace,
      releaseWorkspaceDoc: free, readAttachment, onProgress })
  }
  const doc = await readWorkspace(request.workspaceId)
  try {
    if (doc.id !== request.workspaceId) throw new Error("Stored document ID does not match the current board")
    const { bytes, manifest } = await buildWorkspaceBundle(doc, readAttachment)
    return { bytes, title: doc.title, missingAttachmentCount: manifest.missingBlobHashes.length }
  } finally { free(doc) }
}

export async function importWorkspaceBundle(file: File) {
  const result = await readWorkspaceBundleV2(new Uint8Array(await file.arrayBuffer()))
  if (!result.ok) throw new Error(result.error.message)
  const { doc, blobs, manifest } = result.value
  try {
    const importedDocument = toJS(doc)
    let omittedAutomations = 0
    const bytesById = new Map(blobs.map(blob => [blob.blobId, blob.bytes]))
    const restoreAttachment = async (reference: FileReference): Promise<FileReference> => {
      const descriptor = blobDescriptor(reference)
      const bytes = descriptor && bytesById.get(descriptor.blobId)
      if (!descriptor || !bytes) return reference
      await writeStoredAttachment(descriptor, bytes)
      return descriptor
    }
    for (const entity of Object.values(importedDocument.entities)) {
      if (hasEntityKind(entity, "automation")) omittedAutomations++
      if (hasEntityKind(entity, "document") && entity.file) entity.file = await restoreAttachment(entity.file)
      if (hasEntityKind(entity, "artifact")) {
        entity.pdf = await restoreAttachment(entity.pdf)
        if (entity.sourceMarkdown) entity.sourceMarkdown = await restoreAttachment(entity.sourceMarkdown)
      }
    }
    return { importedDocument, omittedAutomations, missingAttachments: manifest.missingBlobHashes.length }
  } finally { free(doc) }
}
