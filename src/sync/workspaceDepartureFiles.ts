import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { readStoredAttachmentStream } from "../attachments"
import { canonicalizeJson } from "../domain/identity"
import { verifyWorkspaceDeparture, type WorkspaceDeparture } from "./meshRecords"
import { inspectDocument } from "./workspaceDocumentWorkerClient"

export async function localDepartureFiles(bytes: Uint8Array, departure: WorkspaceDeparture): Promise<BlobDescriptor[]> {
  const files = await inspectDocument({ kind: "departure-files", bytes, heads: departure.record.payload.workspaceHeads })
  const available: BlobDescriptor[] = []
  for (const descriptor of files) {
    if (await readStoredAttachmentStream(descriptor)) available.push(descriptor)
  }
  return available
}

/** The receipt covers the signed, admitted journal frontier and locally durable attachment bytes. */
export async function receiveDepartureFiles(delivery: unknown, workspaceId: string, remotePersonId: string,
  read: () => Promise<Uint8Array>, persist: (descriptor: BlobDescriptor) => Promise<void>): Promise<void> {
  const value = delivery as { departure: WorkspaceDeparture; blobs: BlobDescriptor[] } | null
  if (!value || !Array.isArray(value.blobs)) throw new Error("Invalid departure delivery")
  const { record } = verifyWorkspaceDeparture(value.departure, workspaceId)
  if (record.payload.personId !== remotePersonId) throw new Error("Departure signer differs from the current peer")
  const files = await inspectDocument({ kind: "departure-files", bytes: await read(), heads: record.payload.workspaceHeads })
  const referenced = new Map(files.map(descriptor => [canonicalizeJson(descriptor), descriptor]))
  if (value.blobs.length > referenced.size) throw new Error("Departure file is not referenced by the final document")
  const descriptors = value.blobs.map(input => {
    const descriptor = referenced.get(canonicalizeJson(input))
    if (!descriptor) throw new Error("Departure file is not referenced by the final document")
    return descriptor
  })
  for (const descriptor of descriptors) await persist(descriptor)
}
