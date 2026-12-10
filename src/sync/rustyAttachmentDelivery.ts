import { verifyBlobBytes, type BlobDescriptor } from "@meta-uber/mesh-blob"
import type { useTincanban } from "../state"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { createAttachmentAccessGuard } from "./attachmentAccess"
import { readRustyWorkspaceBlob } from "./rustyWorkspaceBlob"
import { workspaceRustyFetcher } from "./workspaceRustyFetcher"
import { collectAttachmentBytes, readStoredAttachment } from "../attachments"
import { cacheAttachmentStream, fitsAttachmentCache } from "../attachmentBlobStore"

type AttachmentApp = Pick<ReturnType<typeof useTincanban>, "withWorkspaceDoc" | "getCurrentProfile">

/** Keep request lifetime checks with the on-demand file path, including its final async return. */
export async function guardedAttachmentRead<T>(guard: () => void, read: () => Promise<T>): Promise<T> {
  guard()
  const result = await read()
  guard()
  return result
}

/** Read known encrypted replicas first; peers remain available when storage is offline. */
export function fetchRustyAttachment(...args: Parameters<typeof fetchAttachmentBytes>): Promise<Uint8Array | undefined> {
  return guardedAttachmentRead(args[3], () => fetchAttachmentBytes(...args))
}

async function fetchAttachmentBytes(app: AttachmentApp, workspaceId: string, descriptor: BlobDescriptor,
  ensureCurrent: () => void, fallback?: (descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>): Promise<Uint8Array | undefined> {
  const peerDescriptor = structuredClone(descriptor)
  const { blobId, size, name, mediaType } = peerDescriptor
  const requested = { blobId, size, name, mediaType }
  ensureCurrent()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Attachment identity is unavailable")
  const configurations = await getReplicaConfigurations(profile.identity.personId)
  ensureCurrent()
  const failures: unknown[] = []
  let lastGuard = async () => { ensureCurrent() }
  for (const config of configurations) {
    if (config.workspaceId !== workspaceId || config.removalPending) continue
    const guard = await createAttachmentAccessGuard(app, config, requested, "read", ensureCurrent)
    const fetcher = workspaceRustyFetcher(config, profile, guard)
    lastGuard = guard
    try {
      let directlyRead: Uint8Array | undefined
      const restored = await readRustyWorkspaceBlob(config, requested, fetcher, guard, async source => {
        if (fitsAttachmentCache(requested.size)) {
          await cacheAttachmentStream(requested, source, { ensureCurrent })
        } else {
          directlyRead = await collectAttachmentBytes(requested, source)
        }
      })
      if (restored) {
        const bytes = directlyRead ?? await readStoredAttachment(requested)
        await guard()
        if (bytes) return bytes
      }
    } catch (cause) {
      // Access changes are terminal. Transport failures may use another authorized source.
      await guard()
      failures.push(cause)
    }
  }
  if (fallback) {
    ensureCurrent()
    await lastGuard()
    let bytes: Uint8Array | undefined
    try { bytes = await fallback(structuredClone(peerDescriptor)) } catch (cause) { failures.push(cause) }
    ensureCurrent()
    await lastGuard()
    if (bytes) {
      await verifyBlobBytes(requested, bytes)
      ensureCurrent()
      await lastGuard()
      return bytes
    }
  }
  if (failures.length) throw new AggregateError(failures, "File unavailable from Rusty and connected devices. Retry when a connection is available.")
  return undefined
}
