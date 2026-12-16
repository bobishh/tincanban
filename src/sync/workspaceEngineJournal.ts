import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2, WorkspaceGrant } from "../domain/model"
import type { WorkspaceTransactionContext } from "../storage"
import type { WorkspaceEngineCheckpoint } from "../storageJournal"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import { admitWorkspaceEngineBootstrap, evaluateWorkspaceCheckpoint, workspaceEngineIdentityConfiguration,
  type WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { peerStore } from "./peerStore"
import type { WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { workspaceEngineHistoryLineage } from "./workspaceEngineHistory"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { evaluateWorkspaceInWorker } from "./workspaceEngineWorkerClient"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"

export async function initializeWorkspaceEngine(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  proofs: WorkspaceChangeAuthorization[]): Promise<WorkspaceEngineCheckpoint | undefined> {
  if (typeof window === "undefined") {
    if (typeof indexedDB === "undefined") return
    const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
    const { currentOwner, currentEpoch, ...controls } = authority
    const config = JSON.stringify({ ...workspaceEngineIdentityConfiguration(profile, currentEpoch), archiveAuthority })
    const empty = Automerge.init<WorkspaceDocumentV2>()
    try {
      const changes = Automerge.getChanges(empty, doc)
      if (changes.length !== 1 || proofs.length !== 1) throw new Error("Workspace genesis requires one signed change")
      const snapshot = { ...controls, workspaceId: doc.id, expectedCurrentOwner: currentOwner, document: Array.from(Automerge.save(empty)) }
      return {
        authorityFingerprint: fingerprint,
        configuration: config,
        bytes: evaluateWorkspaceCheckpoint(config, snapshot, undefined,
          { type: "commitSignedChange", change: Array.from(changes[0]!), proof: proofs[0] }).checkpoint,
      }
    } finally {
      Automerge.free(empty)
    }
  }
  throw new Error("Workspace journal creation requires a worker")
}

export async function advanceWorkspaceEngine(transaction: WorkspaceTransactionContext, doc: WorkspaceDocumentV2,
  profile: LocalProfile, change: Uint8Array, authorizations: WorkspaceChangeAuthorization[]) {
  const checkpoint = await transaction.readEngineCheckpoint()
  if (!checkpoint) return
  const [proof] = authorizations
  if (authorizations.length !== 1 || !proof) throw new Error("Workspace command requires one authorization")
  const refreshed = await refreshWorkspaceEngineAuthority(doc, profile, checkpoint, proof.grant?.payload.accessEpoch)
  const current = refreshed?.checkpoint ?? checkpoint
  const result = evaluateWorkspaceCheckpoint(current.configuration, null, current.bytes,
    { type: "commitSignedChange", change: Array.from(change), proof, includeEditorDocument: true })
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return {
    checkpoint: { ...current, bytes: result.checkpoint },
    document: Uint8Array.from(result.editorDocument),
  }
}

/** Install the signed document carried by an approved Identity enrollment. */
export async function receiveWorkspaceEngineBootstrap(doc: WorkspaceDocumentV2, bytes: Uint8Array,
  profile: Pick<LocalProfile, "identity" | "certificate">, proofs: WorkspaceChangeAuthorization[], previous?: WorkspaceEngineCheckpoint,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline) {
  const baselines = receivedBasis ? await readEngineHistoryLineage(doc.id, receivedBasis) : undefined
  const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
  const credential = await peerStore.getWorkspaceCredential(doc.id)
  const grant = credential?.localGrant as WorkspaceGrant | undefined
  return admitWorkspaceEngineBootstrap({ workspaceId: doc.id, document: bytes, profile, proofs,
    authority, archiveAuthority, fingerprint, grant, previous, baselines })
}

async function readEngineHistoryLineage(workspace: string, basis: WasmVerifiedReceivedHistoryBaseline): Promise<WorkspaceHistoryBaseline[]> {
  const repository = createReceivedHistoryBaselineRepository(workspace, () => {})
  const head = await repository.readActive()
  if (!head || head.baselineId !== receivedHistoryBasisIdentity(basis)?.baselineId) {
    throw new Error("The shared workspace archive no longer matches the received baseline")
  }
  return workspaceEngineHistoryLineage(workspace, head, await repository.readArchiveRecords(), () => {})
}

export async function refreshWorkspaceEngineAuthority(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  profile: LocalProfile, checkpoint: WorkspaceEngineCheckpoint, accessEpoch?: number) {
  const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
  const stored = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const { currentOwner, currentEpoch, ...controls } = authority
  const epoch = accessEpoch ?? (profile.identity.personId === currentOwner.personId ? currentEpoch : stored.localAccessEpoch)
  const config = JSON.stringify({ ...stored, ...workspaceEngineIdentityConfiguration(profile, epoch),
    archiveAuthority: archiveAuthority ?? stored.archiveAuthority })
  if (checkpoint.authorityFingerprint === fingerprint && config === checkpoint.configuration) return
  const snapshot = { ...controls, workspaceId: doc.id, expectedCurrentOwner: currentOwner, document: [] }
  const action = { type: "dispatch", event: { type: "authority", snapshot }, includeEditorDocument: true }
  const result = typeof window === "undefined"
    ? evaluateWorkspaceCheckpoint(config, null, checkpoint.bytes, action)
    : await evaluateWorkspaceCheckpointInWorker(config, checkpoint.bytes, action)
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return {
    checkpoint: { authorityFingerprint: fingerprint, configuration: config, bytes: result.checkpoint },
    document: Uint8Array.from(result.editorDocument),
  }
}

async function evaluateWorkspaceCheckpointInWorker(config: string, checkpoint: string, request: unknown) {
  const result = JSON.parse(await evaluateWorkspaceInWorker(config, "null", checkpoint, JSON.stringify(request), Date.now())) as {
    checkpoint: string; rejection?: string | null; editorDocument?: number[]
  }
  if (result.rejection) throw new Error(result.rejection)
  return result
}
