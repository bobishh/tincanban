import { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import { evaluateWorkspaceInWorker } from "../../runtime/workspaceEngineWorkerClient"
import { readWorkspaceAdmission, type StoredWorkspaceRevision } from "../../storageJournal"
import { defaultStorage } from "../../storage"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"

type AdmissionReader = {
  readAdmission: typeof readWorkspaceAdmission
  readAuthority(workspace: { id: string; ownerPersonId: string }): Promise<{ fingerprint: string }>
}
type Ports = AdmissionReader & { readRevision(workspaceId: string): Promise<string | undefined> }
const defaultPorts: Ports = { readAdmission: readWorkspaceAdmission, readRevision: id => defaultStorage.readWorkspaceRevision(id),
  readAuthority: localWorkspaceAdmissionAuthority }

async function verifiedAdmission(workspaceId: string, ports: AdmissionReader) {
  const admission = await ports.readAdmission(workspaceId)
  if (!admission) throw new Error("Workspace access changed or is pending")
  const authority = await ports.readAuthority({ id: workspaceId, ownerPersonId: admission.ownerPersonId })
  if (authority.fingerprint !== admission.authorityFingerprint) throw new Error("Workspace authority changed during peer delivery")
  return admission
}

/** Signing, revocation and outgoing operations require the exact checkpoint revision. */
export async function assertPeerAuthorityCurrent(workspaceId: string, expectedHeads?: readonly string[], ports: Ports = defaultPorts): Promise<void> {
  const admission = await verifiedAdmission(workspaceId, ports)
  if (expectedHeads && expectedHeads.join() !== admission.heads.join()) throw new Error("Workspace departure frontier is unavailable")
  if (await ports.readRevision(workspaceId) !== admission.revision) throw new Error("Workspace authority changed during peer delivery")
}

export function peerAdmissionKey(admission: Awaited<ReturnType<typeof readWorkspaceAdmission>>) {
  return admission && JSON.stringify([admission.ownerPersonId, admission.authorityFingerprint,
    admission.admissionKey, admission.reviewEmpty, admission.heads])
}

/** Delivery progress can advance while routing a request. The SDK still verifies the sender on the current checkpoint. */
export async function readPeerDeliveryAuthority(workspaceId: string, ports: AdmissionReader = defaultPorts): Promise<string> {
  const key = peerAdmissionKey(await verifiedAdmission(workspaceId, ports))
  if (!key || key !== peerAdmissionKey(await ports.readAdmission(workspaceId))) {
    throw new Error("Workspace authority changed during peer delivery")
  }
  return key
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
