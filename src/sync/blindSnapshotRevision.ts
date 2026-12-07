import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { readChatContentRevision } from "../chat/service"
import { canonicalizeJson } from "../domain/identity"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { admissionPolicy } from "./workspaceAdmissionCheckpoint"
import { WorkspaceUnavailableError } from "../workspaceAvailability"
import { readStoredWorkspaceOwner } from "./workspaceDocumentWorkerClient"

/** Bind unchanged polling to durable raw evidence, current rights and bounded chat export. */
export function createBlindSnapshotRevision(app: Pick<ReturnType<typeof useTincanban>, "getCurrentProfile">) {
  let cachedRoot: { id: string; ownerPersonId: string; revision: string } | undefined
  return async (id: string): Promise<string | undefined> => {
    const revision = await defaultStorage.readWorkspaceRevision(id)
    if (!revision) return undefined
    if (cachedRoot?.id !== id || cachedRoot.revision !== revision) {
      const ownerPersonId = await (typeof window === "undefined"
        ? defaultStorage.readWorkspaceOwner(id) : readStoredWorkspaceOwner(id))
      if (ownerPersonId === undefined) throw new WorkspaceUnavailableError()
      cachedRoot = { id, ownerPersonId, revision }
    }
    const profile = app.getCurrentProfile() ?? undefined
    const context = await localWorkspaceAdmissionAuthority(cachedRoot, profile)
    const chatRevision = await readChatContentRevision(id)
    if (await defaultStorage.readWorkspaceRevision(id) !== revision ||
      (await localWorkspaceAdmissionAuthority(cachedRoot, profile)).fingerprint !== context.fingerprint ||
      await readChatContentRevision(id) !== chatRevision) return undefined
    return canonicalizeJson([revision, context.fingerprint, admissionPolicy(), chatRevision])
  }
}
