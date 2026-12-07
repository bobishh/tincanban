import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { useTincanban } from "../state"
import type { LocalProfile } from "../domain/identity"
import { assertSigningContextCurrent } from "../domain/signingContext"
import { assertWorkspaceAttachment } from "../app/workspaceMetadata"
import { authorityValidationFingerprint, readWorkspaceSigningAuthority, workspaceRole } from "./changeAuthorization"
import type { BlindReplicaConfig } from "./blindReplication"
import { getPrivateReplicaProgress } from "./privateReplicaRepository"
import { workspaceSigningContext } from "./workspaceSigning"

type AttachmentApp = Pick<ReturnType<typeof useTincanban>, "withWorkspaceDoc" | "getCurrentProfile">

/** Bind private file I/O to the current device, connection and admitted document reference. */
export async function createAttachmentAccessGuard(app: AttachmentApp, config: BlindReplicaConfig,
  descriptor: BlobDescriptor, mode: "read" | "upload", ensureCurrent: () => void = () => {}): Promise<() => Promise<void>> {
  const connection = structuredClone(config)
  const { blobId, name, mediaType, size, hash } = descriptor
  const requested = { blobId, name, mediaType, size, hash }
  const active = app.getCurrentProfile()
  if (!active) throw new Error("Attachment identity is unavailable")
  const profile = { ...active, identity: structuredClone(active.identity), device: structuredClone(active.device),
    certificate: structuredClone(active.certificate), privateKeys: { ...active.privateKeys } }
  const personId = profile.identity.personId
  const deviceId = profile.device.deviceId
  const guardIdentity = () => {
    ensureCurrent()
    const current = app.getCurrentProfile()
    if (current?.identity.personId !== personId || current.identity.publicKey !== profile.identity.publicKey ||
        current.device.deviceId !== deviceId || current.device.publicKey !== profile.device.publicKey ||
        current.certificate.signature !== profile.certificate.signature) {
      throw new Error("Attachment identity changed during transfer")
    }
  }
  const readReference = async (signer?: LocalProfile, stored?: Awaited<ReturnType<typeof readWorkspaceSigningAuthority>>) => {
    guardIdentity()
    await getPrivateReplicaProgress(personId, connection)
    let result
    if (typeof window === "undefined") {
      result = await app.withWorkspaceDoc(connection.workspaceId, async doc => {
        guardIdentity()
        assertWorkspaceAttachment(doc, connection.workspaceId, requested)
        const role = signer ? await workspaceRole(doc, signer, stored) : undefined
        return { id: doc.id, ownerPersonId: doc.ownerPersonId, role }
      })
    } else {
      const { readStoredAttachmentAccess } = await import("./workspaceDocumentWorkerClient")
      const authorization = signer && stored ? { profile: { identity: signer.identity, device: signer.device, certificate: signer.certificate },
        authorityFingerprint: authorityValidationFingerprint(stored.authority) } : undefined
      result = await readStoredAttachmentAccess(connection.workspaceId, requested, authorization)
    }
    guardIdentity()
    return result
  }
  const doc = await readReference()
  const { context } = await workspaceSigningContext(doc, profile, `attachment-${mode}`, "workspaceId", undefined, {
    readAuthority: async () => {
      guardIdentity()
      const authority = await readWorkspaceSigningAuthority(connection.workspaceId)
      guardIdentity()
      return authority
    },
    authorityFingerprint: authorityValidationFingerprint,
    workspaceRole: async (_captured, signer, stored) => {
      const { role } = await readReference(signer, stored)
      if (!role) throw new Error("Attachment signing permission is unavailable")
      return role
    },
  })
  return async () => {
    guardIdentity()
    await assertSigningContextCurrent(context)
    await getPrivateReplicaProgress(personId, connection)
    guardIdentity()
  }
}
