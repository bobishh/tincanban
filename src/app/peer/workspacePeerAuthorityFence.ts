import { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import { evaluateWorkspaceInWorker } from "../../runtime/workspaceEngineWorkerClient"
import { readWorkspaceAdmission, type StoredWorkspaceRevision } from "../../storageJournal"
import { defaultStorage } from "../../storage"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"

type Admission = { revision: string; ownerPersonId: string; authorityFingerprint: string }
type Ports = {
  readAdmission(workspaceId: string): Promise<Admission | undefined>
  readRevision(workspaceId: string): Promise<string | undefined>
  readAuthority(workspace: { id: string; ownerPersonId: string }): Promise<{ fingerprint: string }>
}
const defaultPorts: Ports = { readAdmission: readWorkspaceAdmission, readRevision: id => defaultStorage.readWorkspaceRevision(id),
  readAuthority: localWorkspaceAdmissionAuthority }

/** A peer operation may use catalog data only when it matches the admitted checkpoint. */
export async function assertPeerAuthorityCurrent(workspaceId: string, ports: Ports = defaultPorts): Promise<void> {
  const admission = await ports.readAdmission(workspaceId)
  if (!admission) throw new Error("Workspace access changed or is pending")
  const authority = await ports.readAuthority({ id: workspaceId, ownerPersonId: admission.ownerPersonId })
  if (authority.fingerprint !== admission.authorityFingerprint || await ports.readRevision(workspaceId) !== admission.revision) {
    throw new Error("Workspace authority changed during peer delivery")
  }
}

/** Inspect one immutable SDK checkpoint while the caller owns the workspace mutation lock. */
export function inspectAdmittedWorkspace(workspaceId: string, current: StoredWorkspaceRevision) {
  const checkpoint = current.workspaceEngine
  if (!checkpoint || current.recoveryPending) throw new Error("Workspace checkpoint is unavailable")
  const readOnly = async (): Promise<never> => { throw new Error("Workspace checkpoint inspection is read only") }
  return new BrowserWorkspaceRuntime<WorkspaceDocumentV2>({ workspace: workspaceId,
    config: null, initialSnapshot: null, policy: { evaluateWorkspace: evaluateWorkspaceInWorker },
    storage: { read: async () => ({ revision: current.revision, bytes: checkpoint.bytes, configuration: checkpoint.configuration }),
      compareAndSet: readOnly },
    blobs: { async readRange() { return undefined }, putStream: readOnly }, handshake: () => undefined, connect: readOnly })
}
