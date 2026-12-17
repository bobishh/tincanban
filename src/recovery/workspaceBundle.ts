import type { StoredWorkspaceRevision, StoredWorkspaceSnapshot } from "../storageJournal"
import { free, toJS, type Doc } from "@automerge/automerge/slim"
import { blobDescriptor, writeStoredAttachment } from "../attachments"
import { hasEntityKind, type FileReference, type WorkspaceDocumentV2 } from "../domain/model"
import { buildWorkspaceBundle, createAllWorkspaceArchive, readWorkspaceBundleV2, type WorkspaceExportProgress } from "../domain/workspaceBundle"
import { importWorkspaceArchiveAttachment, readWorkspaceArchiveAttachment } from "./workspaceArchiveAttachments"

export type WorkspaceBundleExportRequest = { kind: "workspace-bundle-export" } & (
  { mode: "single"; workspaceId: string } | { mode: "all"; personId: string }
)

async function readAdmittedWorkspace(workspaceId: string) {
  const { loadWorkspaceEngineDocument } = await import("../runtime/workspaceEngineCheckpoint")
  const saved = await loadWorkspaceEngineDocument(workspaceId)
  if (!saved) throw new Error("Workspace checkpoint is unavailable for export")
  return saved.doc
}

export async function exportStoredWorkspaceBundles(request: WorkspaceBundleExportRequest, onProgress: (progress: WorkspaceExportProgress) => void) {
  if (request.mode === "single") {
    const doc = await readAdmittedWorkspace(request.workspaceId)
    try {
      const { bytes, manifest } = await buildWorkspaceBundle(doc, readWorkspaceArchiveAttachment)
      return { bytes, title: doc.title, missingAttachmentCount: manifest.missingBlobHashes.length }
    } finally { free(doc) }
  }
  const { defaultStorage } = await import("../storage")
  const root = await defaultStorage.loadPersonalRootForIdentity(request.personId)
  if (!root || root.identity.personId !== request.personId) throw new Error("Identity is unavailable for board export")
  const included = new Set(Object.values(root.workspaces ?? {}).filter(reference => !reference.forgotten).map(reference => reference.workspaceId))
  const catalog = await defaultStorage.listWorkspaceCatalog()
  const available = catalog.available.filter(board => included.has(board.id))
  const archived = catalog.archived.filter(board => included.has(board.id))
  const found = new Set([...available, ...archived].map(board => board.id))
  const retained = [...included].filter(id => !found.has(id)).map(id => ({ id, title: id }))
  return createAllWorkspaceArchive({ available: [...available, ...retained], archived, readWorkspaceDoc: readAdmittedWorkspace,
    readOriginal: async id => found.has(id) ? undefined : readOwnedOriginal(id, request.personId),
    releaseWorkspaceDoc: doc => free(doc as Doc<WorkspaceDocumentV2>),
    readAttachment: readWorkspaceArchiveAttachment, onProgress })
}

// This path never admits the original to the editor or changes its stored format.
async function readOwnedOriginal(id: string, personId: string) {
  const { openWorkspaceJournal, requestResult, transactionDone } = await import("../storageJournal")
  const transaction = (await openWorkspaceJournal()).transaction(["revisions", "snapshots"])
  const [revision, snapshot] = await Promise.all([
    requestResult(transaction.objectStore("revisions").get(id) as IDBRequest<StoredWorkspaceRevision | undefined>),
    requestResult(transaction.objectStore("snapshots").get(id) as IDBRequest<StoredWorkspaceSnapshot | undefined>), transactionDone(transaction),
  ])
  if (revision?.workspaceId !== id || revision.workspaceEngine || revision.recoveryPending || revision.authorityIntent ||
      snapshot?.workspaceId !== id || snapshot.ownerPersonId !== personId || !snapshot.bytes) {
    throw new Error("A retained workspace is unavailable for export")
  }
  return { bytes: snapshot.bytes, ownerPersonId: personId, heads: snapshot.heads }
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
      if (descriptor.blobId.startsWith("sha256:")) return importWorkspaceArchiveAttachment(descriptor, bytes)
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
