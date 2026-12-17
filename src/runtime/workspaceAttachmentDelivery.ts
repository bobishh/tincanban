import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { useTincanban } from "../state"
import { collectAttachmentBytes, readStoredAttachment } from "../attachments"
import { cacheAttachmentStream, fitsAttachmentCache } from "../attachmentBlobStore"
import type { AttachmentSource, ReadAttachmentSource } from "../app/rusty/attachmentReplicationTypes"

type AttachmentApp = Pick<ReturnType<typeof useTincanban>, "getCurrentProfile">

async function receiveAttachment(descriptor: BlobDescriptor, read: AttachmentSource, ensureCurrent: () => void) {
  const { source } = read
  let bytes: Uint8Array | undefined
  if (fitsAttachmentCache(descriptor.size)) {
    await cacheAttachmentStream(descriptor, source, { ensureCurrent: () => { ensureCurrent(); read.assertActive() } })
    bytes = await readStoredAttachment(descriptor)
  } else bytes = await collectAttachmentBytes(descriptor, source)
  await read.ensureCurrent()
  return bytes
}

/** Read known encrypted replicas first; peers remain available when storage is offline. */
export async function fetchWorkspaceAttachment(app: AttachmentApp, workspaceId: string, descriptor: BlobDescriptor,
  ensureCurrent: () => void, fallback?: ReadAttachmentSource): Promise<Uint8Array | undefined> {
  const requested = structuredClone(descriptor)
  ensureCurrent()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Attachment identity is unavailable")
  ensureCurrent()
  const failures: unknown[] = []
  const { getReplicaConfigurations } = await import("../app/rusty/privateReplicaRepository")
  const configs = (await getReplicaConfigurations(profile.identity.personId)).filter(config => config.workspaceId === workspaceId && !config.removalPending)
  for (const config of configs) {
    try {
      const { workspaceSyncAccess } = await import("../app/rusty/workspaceSyncAccess")
      const access = await workspaceSyncAccess(app, config, ensureCurrent)
      const { openBrowserWorkspaceEngine } = await import("./browserWorkspaceEngine")
      const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, readOnly: true,
        mirror: access.mirror, rusty: access.rusty, assertActive: ensureCurrent,
        connect: async () => { throw new Error("Peer routes are managed by the Iroh host") }, handshake: () => undefined, notify: () => {} })
      if (!runtime) throw new Error("Workspace checkpoint is unavailable for Rusty attachment")
      const bytes = await access.run(() => receiveAttachment(requested, { source: runtime.readBlobRange(requested, 0, requested.size, { source: "mirror" }),
        assertActive: ensureCurrent, ensureCurrent: access.ensureCurrent }, ensureCurrent))
      if (bytes) return bytes
    } catch (cause) { failures.push(cause) }
  }
  if (fallback) {
    ensureCurrent()
    let bytes: Uint8Array | undefined
    try {
      const read = await fallback(structuredClone(requested))
      if (read) bytes = await receiveAttachment(requested, read, ensureCurrent)
    } catch (cause) { failures.push(cause) }
    ensureCurrent()
    if (bytes) return bytes
  }
  if (failures.length) throw new AggregateError(failures, "File unavailable from Rusty and connected devices. Retry when a connection is available.")
  return undefined
}
