import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { BlobByteSource } from "@meta-uber/mesh-blob/stream"

export type AttachmentSource = { source: BlobByteSource; assertActive(): void; ensureCurrent(): Promise<void> }
export type ReadAttachmentSource = (descriptor: BlobDescriptor) => Promise<AttachmentSource | undefined>

export type AttachmentCoverageStatus = {
  workspaceId: string
  descriptor: BlobDescriptor
  phase: "checking" | "uploading" | "complete" | "missing-source" | "incomplete" | "unavailable" | "denied" | "unsupported" | "capacity"
  label: string
  error?: string
}
