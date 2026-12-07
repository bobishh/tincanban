import { free, toJS } from "@automerge/automerge/slim"
import { verifyBlobBytes } from "@meta-uber/mesh-blob"
import { blobDescriptor, readStoredAttachment, writeStoredAttachment } from "../attachments"
import { hasEntityKind, type FileReference } from "../domain/model"
import { buildWorkspaceBundle, createAllWorkspaceArchive, readWorkspaceBundleV2, referenceBlobId,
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
    let omittedAutomations = 0
    const bytesById = new Map(blobs.map(blob => [blob.blobId, blob.bytes]))
    for (const entity of Object.values(doc.entities)) {
      if (hasEntityKind(entity, "automation")) omittedAutomations++
      const references = hasEntityKind(entity, "document") ? [entity.file]
        : hasEntityKind(entity, "artifact") ? [entity.pdf, entity.sourceMarkdown] : []
      for (const reference of references) {
        if (!reference) continue
        const descriptor = blobDescriptor(reference)
        const blobId = referenceBlobId(reference)
        const bytes = blobId ? bytesById.get(blobId) : undefined
        if (descriptor && bytes) {
          await verifyBlobBytes(descriptor, bytes)
          await writeStoredAttachment(descriptor, bytes)
        }
      }
    }
    return { importedDocument: toJS(doc), omittedAutomations, missingAttachments: manifest.missingBlobHashes.length }
  } finally { free(doc) }
}
