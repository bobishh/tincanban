import { blobDescriptor, isBlobReference } from "../domain/filePresentation"
import type { FileReference } from "../domain/model"
import type { AttachmentCoverageStatus } from "../app/rusty/attachmentReplicationTypes"

export type { AttachmentCoverageStatus } from "../app/rusty/attachmentReplicationTypes"

export type AttachmentCoveragePresentation = { label: string; error?: string }

const fallback: AttachmentCoveragePresentation = { label: "Not confirmed on Rusty" }

function matchesFile(status: AttachmentCoverageStatus, workspaceId: string, file: FileReference): boolean {
  const expected = blobDescriptor(file)
  const descriptor = status.descriptor
  return expected !== undefined && status.workspaceId === workspaceId && descriptor.blobId === expected.blobId &&
    descriptor.name === expected.name &&
    descriptor.mediaType === expected.mediaType && descriptor.size === expected.size
}

function nonCompletePriority(status: AttachmentCoverageStatus): number {
  switch (status.phase) {
    case "uploading": return 0
    case "checking": return 1
    case "missing-source": return 2
    case "incomplete": return 3
    case "denied": return 4
    case "capacity": return 5
    case "unsupported": return 6
    case "unavailable": return 7
    case "complete": return 8
  }
}

export function attachmentCoveragePresentation(
  coverage: Record<string, AttachmentCoverageStatus[]> | undefined,
  workspaceId: string | undefined,
  file: FileReference | undefined,
): AttachmentCoveragePresentation {
  if (!coverage || !workspaceId || !file || !isBlobReference(file)) return fallback
  const matching = Object.values(coverage).flat().filter(status => matchesFile(status, workspaceId, file))
  if (matching.some(status => status.phase === "complete")) return { label: "Complete on Rusty" }
  const current = matching.sort((left, right) => nonCompletePriority(left) - nonCompletePriority(right))[0]
  if (!current) return fallback
  return {
    label: current.label,
    ...(current.error ? { error: current.error } : {}),
  }
}
