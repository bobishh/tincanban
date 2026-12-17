import { blobDescriptor } from "./filePresentation"
import { hasEntityKind } from "./model"
import * as Automerge from "@automerge/automerge/slim"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import type { CommandResult, FileReference, WorkspaceDocumentV2 } from "./model"
import { validateWorkspaceDoc } from "./model"
import { canonicalizeJson } from "./identity"

export type BundleManifest = { format: "tincanban" | "match"; version: 2; workspaceId: string; heads?: string[]; includedBlobHashes: string[]; missingBlobHashes: string[]; proofFormatVersion?: number; exportedAt?: string }
export type BundleBlob = { blobId: string; bytes: Uint8Array }
export type ReadBundleBlob = (reference: FileReference) => Promise<Uint8Array | undefined>

export async function exportWorkspaceBundleV2(doc: WorkspaceDocumentV2, readBlob?: ReadBundleBlob): Promise<Uint8Array> {
  return (await buildWorkspaceBundle(doc, readBlob)).bytes
}

export async function buildWorkspaceBundle(doc: WorkspaceDocumentV2, readBlob?: ReadBundleBlob) {
  const validation = validateWorkspaceDoc(doc)
  if (!validation.ok) throw new Error(validation.error.message)
  return packWorkspace(doc, Automerge.save(doc as Automerge.Doc<WorkspaceDocumentV2>), readBlob)
}

async function packWorkspace(doc: WorkspaceDocumentV2, bytes: Uint8Array, readBlob?: ReadBundleBlob) {
  const blobs = await bundleBlobs(doc, readBlob)
  const manifest: BundleManifest = { format: "tincanban", version: 2, workspaceId: doc.id, heads: Automerge.getHeads(doc as Automerge.Doc<WorkspaceDocumentV2>).sort(), includedBlobHashes: blobs.included.map(blob => blob.blobId), missingBlobHashes: blobs.missing, exportedAt: new Date().toISOString() }
  const files: Record<string, Uint8Array> = { "manifest.json": strToU8(JSON.stringify(manifest, null, 2)), "workspace.automerge": bytes, "workspace.json": strToU8(canonicalizeJson(doc)) }
  for (const blob of blobs.included) files[blobArchivePath(blob.blobId)] = blob.bytes
  return { bytes: zipSync(files), manifest }
}

export async function readWorkspaceBundleV2(bundleBytes: Uint8Array): Promise<CommandResult<{ doc: WorkspaceDocumentV2; manifest: BundleManifest; blobs: BundleBlob[] }>> {
  let archive: Record<string, Uint8Array>
  try { archive = unzipSync(bundleBytes) } catch { return unsupported("Failed to unzip bundle") }
  const manifestFile = archive["manifest.json"]
  const automergeFile = archive["workspace.automerge"]
  if (!manifestFile || !automergeFile) return unsupported("Invalid bundle structure")
  let manifest: BundleManifest
  try { manifest = JSON.parse(strFromU8(manifestFile)) as BundleManifest } catch { return unsupported("Corrupt manifest.json") }
  if (!isBundleManifest(manifest)) return unsupported("Unsupported bundle format")
  let doc: Automerge.Doc<WorkspaceDocumentV2>
  try { doc = Automerge.load<WorkspaceDocumentV2>(automergeFile) } catch { return unsupported("Corrupt workspace.automerge bytes") }
  let retained = false
  try {
    const result = validateWorkspaceBundle(doc, manifest, archive)
    retained = result.ok
    return result
  } finally { if (!retained) Automerge.free(doc) }
}

function validateWorkspaceBundle(doc: Automerge.Doc<WorkspaceDocumentV2>, manifest: BundleManifest, archive: Record<string, Uint8Array>):
  CommandResult<{ doc: WorkspaceDocumentV2; manifest: BundleManifest; blobs: BundleBlob[] }> {
  if (manifest.workspaceId !== doc.id) return unsupported("Manifest workspaceId does not match document")
  const validation = validateWorkspaceDoc(doc)
  if (!validation.ok) return { ok: false, error: validation.error }
  const referencedBlobIds = new Set(attachmentReferences(doc).map(referenceBlobId).filter((value): value is string => Boolean(value)))
  if (isPreAttachmentBundle(manifest)) {
    manifest.includedBlobHashes = []
    manifest.missingBlobHashes = [...referencedBlobIds]
  } else if (!validAttachmentManifest(manifest, referencedBlobIds)) return unsupported("Attachment manifest does not match the workspace")
  const blobs = manifest.includedBlobHashes.map(blobId => {
    const bytes = archive[blobArchivePath(blobId)]
    return bytes ? { blobId, bytes } : undefined
  })
  if (blobs.some(blob => !blob)) return unsupported("A declared attachment is missing from the bundle")
  return { ok: true, value: { doc, manifest, blobs: blobs as BundleBlob[] } }
}

async function bundleBlobs(doc: WorkspaceDocumentV2, readBlob?: ReadBundleBlob) {
  const seen = new Set<string>(), included: BundleBlob[] = [], missing: string[] = []
  for (const reference of attachmentReferences(doc)) {
    const blobId = referenceBlobId(reference)
    if (!blobId || seen.has(blobId)) continue
    seen.add(blobId)
    const bytes = readBlob ? await readBlob(reference) : undefined
    if (bytes) included.push({ blobId, bytes }); else missing.push(blobId)
  }
  return { included, missing }
}

function attachmentReferences(doc: WorkspaceDocumentV2): FileReference[] {
  return Object.values(doc.entities).flatMap(entity => hasEntityKind(entity, "document") ? entity.file ? [entity.file] : [] : hasEntityKind(entity, "artifact") ? [entity.pdf, entity.sourceMarkdown].filter((reference): reference is FileReference => reference !== null) : [])
}

function referenceBlobId(reference: FileReference): string | undefined {
  return blobDescriptor(reference)?.blobId
}

function blobArchivePath(blobId: string): string { return `blobs/${encodeURIComponent(blobId)}` }
function unsupported(message: string): CommandResult<never> { return { ok: false, error: { code: "unsupported_format", message } } }
function uniqueAndReferenced(blobIds: string[], referencedBlobIds: Set<string>): boolean {
  return new Set(blobIds).size === blobIds.length && blobIds.every(blobId => referencedBlobIds.has(blobId))
}
function isPreAttachmentBundle(manifest: BundleManifest): boolean {
  return manifest.proofFormatVersion === 1 && manifest.includedBlobHashes.length === 0 && manifest.missingBlobHashes.length === 0
}
function validAttachmentManifest(manifest: BundleManifest, referencedBlobIds: Set<string>): boolean {
  return uniqueAndReferenced(manifest.includedBlobHashes, referencedBlobIds)
    && uniqueAndReferenced(manifest.missingBlobHashes, referencedBlobIds)
    && !manifest.includedBlobHashes.some(blobId => manifest.missingBlobHashes.includes(blobId))
    && manifest.includedBlobHashes.length + manifest.missingBlobHashes.length === referencedBlobIds.size
}
function isBundleManifest(value: unknown): value is BundleManifest {
  if (!value || typeof value !== "object") return false
  const manifest = value as Record<string, unknown>
  return (manifest.format === "tincanban" || manifest.format === "match") && manifest.version === 2 && typeof manifest.workspaceId === "string" && Array.isArray(manifest.includedBlobHashes) && manifest.includedBlobHashes.every(value => typeof value === "string") && Array.isArray(manifest.missingBlobHashes) && manifest.missingBlobHashes.every(value => typeof value === "string") && (manifest.proofFormatVersion === undefined || manifest.proofFormatVersion === 1)
}

export type WorkspaceExportSummary = { id: string; title: string }
export type WorkspaceExportProgress = { completed: number; total: number }

export async function createAllWorkspaceArchive(options: {
  available: readonly WorkspaceExportSummary[]
  archived: readonly WorkspaceExportSummary[]
  readWorkspaceDoc(id: string): Promise<WorkspaceDocumentV2>
  readOriginal?(id: string): Promise<{ bytes: Uint8Array; ownerPersonId: string; heads: string[] } | undefined>
  releaseWorkspaceDoc?(doc: WorkspaceDocumentV2): void
  readAttachment(reference: FileReference): Promise<Uint8Array | undefined>
  onProgress?(progress: WorkspaceExportProgress): void
}): Promise<{ bytes: Uint8Array; workspaceCount: number; missingAttachmentCount: number }> {
  const unique = new Map<string, WorkspaceExportSummary>()
  for (const summary of [...options.available, ...options.archived]) unique.set(summary.id, summary)
  const workspaces = [...unique.values()].sort((left, right) => left.id.localeCompare(right.id))
  if (workspaces.length === 0) throw new Error("No locally available boards to export")

  const files: Record<string, Uint8Array> = {}
  let missingAttachmentCount = 0
  options.onProgress?.({ completed: 0, total: workspaces.length })
  for (let index = 0; index < workspaces.length; index++) {
    const summary = workspaces[index]!
    try {
      const { name, bytes, manifest } = await exportBoard(options, summary.id)
      files[name] = bytes
      missingAttachmentCount += manifest.missingBlobHashes.length
      options.onProgress?.({ completed: index + 1, total: workspaces.length })
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "unknown export error"
      throw new Error(`Could not export “${summary.title}”: ${reason}`, { cause })
    }
  }
  return { bytes: zipSync(files), workspaceCount: workspaces.length, missingAttachmentCount }
}

async function exportBoard(options: Parameters<typeof createAllWorkspaceArchive>[0], id: string) {
  const original = await options.readOriginal?.(id)
  const doc = original ? Automerge.load<WorkspaceDocumentV2>(original.bytes) : await options.readWorkspaceDoc(id)
  try {
    if (doc.id !== id) throw new Error("stored document ID does not match its local catalog entry")
    if (original && (doc.ownerPersonId !== original.ownerPersonId ||
        Automerge.getHeads(doc as Automerge.Doc<WorkspaceDocumentV2>).sort().join() !== [...original.heads].sort().join())) {
      throw new Error("Stored original does not match its owner or frontier")
    }
    const bundle = original ? await packWorkspace(doc, original.bytes, options.readAttachment)
      : await buildWorkspaceBundle(doc, options.readAttachment)
    return { name: workspaceBundleFilename(doc), ...bundle }
  } finally {
    if (original) Automerge.free(doc as Automerge.Doc<WorkspaceDocumentV2>)
    else options.releaseWorkspaceDoc?.(doc)
  }
}

function workspaceBundleFilename(doc: WorkspaceDocumentV2): string {
  const title = safeFilenameStem(doc.title).slice(0, 64) || "board"
  const id = Array.from(doc.id, character => character.codePointAt(0)!.toString(16)).join("-") || "empty"
  return `${title}-${id}.tincanban`
}

function safeFilenameStem(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "")
}
