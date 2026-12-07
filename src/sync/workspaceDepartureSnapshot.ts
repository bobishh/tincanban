import { BLOB_CHUNK_BYTES, type BlobDescriptor } from "@meta-uber/mesh-blob"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { canonicalizeJson } from "../domain/identity"
import { inspectDocument } from "./workspaceDocumentWorkerClient"
import { verifyWorkspaceDeparture, type WorkspaceDeparture } from "./meshRecords"
import type { WorkspaceSetStore } from "./workspaceSet"

type Delivery = { version: 1; departure: WorkspaceDeparture; blobs: BlobDescriptor[] }

async function documentFiles(bytes: string): Promise<{ heads: string[]; files: Map<string, BlobDescriptor> }> {
  const { heads, files } = await inspectDocument({ kind: "departure-files", bytes })
  return { heads, files: new Map(files.map(value => [canonicalizeJson(value), value])) }
}

/** Freeze the sender's actual file obligations; absent bytes do not become invented delivery receipts. */
export async function prepareDepartureSnapshot(snapshot: Uint8Array, departure: WorkspaceDeparture,
  blob: WorkspaceSetStore["blob"]): Promise<Uint8Array> {
  const workspaceId = departure.record.payload.workspaceId
  const entries = meshRustRuntime().state.decodeWorkspaceSet(snapshot, [workspaceId])
  const entry = entries[0]!
  const { files } = await documentFiles(entry.bytes)
  const available: BlobDescriptor[] = []
  for (const descriptor of files.values()) if (await blob?.read(descriptor)) available.push(descriptor)
  entry.mesh = { ...(entry.mesh as object), pendingDepartureDelivery: { version: 1, departure, blobs: available } }
  return meshRustRuntime().state.encodeWorkspaceSet(entries)
}

/** Called before the durable snapshot receipt, while the existing authenticated data channel is still open. */
export async function receiveDepartureFiles(snapshot: Uint8Array, workspaceId: string, remotePersonId: string,
  persist: (descriptor: BlobDescriptor) => Promise<void>): Promise<void> {
  const entries = meshRustRuntime().state.decodeWorkspaceSet(snapshot, [workspaceId])
  for (const entry of entries) {
    const delivery = (entry.mesh as { pendingDepartureDelivery?: Delivery } | undefined)?.pendingDepartureDelivery
    if (!delivery) continue
    if (delivery.version !== 1 || !Array.isArray(delivery.blobs)) throw new Error("Invalid departure delivery")
    const departure = verifyWorkspaceDeparture(delivery.departure, workspaceId)
    const document = await documentFiles(entry.bytes)
    if (departure.record.payload.personId !== remotePersonId ||
      canonicalizeJson([...departure.record.payload.workspaceHeads].sort()) !== canonicalizeJson(document.heads)) {
      throw new Error("Departure delivery differs from the signed final heads")
    }
    if (delivery.blobs.length > document.files.size) throw new Error("Departure file is not referenced by the final document")
    for (const descriptor of delivery.blobs) {
      if (!document.files.has(canonicalizeJson(descriptor))) {
        throw new Error("Departure file is not referenced by the final document")
      }
      await persist(descriptor)
    }
  }
}

export function departureDeliveryRequirements(snapshot: Uint8Array, workspaceId: string) {
  const entry = meshRustRuntime().state.decodeWorkspaceSet(snapshot, [workspaceId])[0]!
  const delivery = (entry.mesh as { pendingDepartureDelivery: Delivery }).pendingDepartureDelivery
  const chunks = delivery.blobs.reduce((count, descriptor) => count + Math.ceil(descriptor.size / BLOB_CHUNK_BYTES), 0)
  return { needsFileTransfer: delivery.blobs.length > 0, timeoutMs: 12_000 + 2_000 * chunks }
}
