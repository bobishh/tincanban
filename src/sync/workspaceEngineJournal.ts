import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2, WorkspaceGrant } from "../domain/model"
import type { WorkspaceTransactionContext } from "../storage"
import type { WorkspaceEngineCheckpoint } from "../storageJournal"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import { evaluateWorkspaceCheckpoint, type WorkspaceEngineConfiguration } from "./workspaceEngineCheckpoint"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { peerStore } from "./peerStore"
import type { WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"

export async function initializeWorkspaceEngine(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  proofs: WorkspaceChangeAuthorization[]): Promise<WorkspaceEngineCheckpoint | undefined> {
  if (typeof window === "undefined") {
    if (typeof indexedDB === "undefined") return
    const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
    const { currentOwner, currentEpoch, ...controls } = authority
    const config = JSON.stringify({ ...configuration(profile, currentEpoch), archiveAuthority })
    const empty = Automerge.init<WorkspaceDocumentV2>()
    try {
      const changes = Automerge.getChanges(empty, doc)
      if (changes.length !== 1 || proofs.length !== 1) throw new Error("Workspace genesis requires one signed change")
      const snapshot = { ...controls, workspaceId: doc.id, expectedCurrentOwner: currentOwner, document: Array.from(Automerge.save(empty)) }
      return {
        authorityFingerprint: fingerprint,
        configuration: config,
        bytes: transition(config, snapshot, undefined,
          { type: "commitSignedChange", change: Array.from(changes[0]!), proof: proofs[0] }),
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

type EngineIdentity = Pick<LocalProfile, "identity" | "certificate">

function configuration(profile: EngineIdentity, accessEpoch: number) {
  return { localPerson: profile.identity.personId, localDevice: profile.certificate.payload.deviceId, localAccessEpoch: accessEpoch }
}

/** Install the signed document carried by an approved Identity enrollment. */
export async function receiveWorkspaceEngineBootstrap(doc: WorkspaceDocumentV2, bytes: Uint8Array,
  profile: EngineIdentity, proofs: WorkspaceChangeAuthorization[], previous?: WorkspaceEngineCheckpoint,
  baselines?: WorkspaceHistoryBaseline[]) {
  const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
  const { currentOwner, currentEpoch, ...controls } = authority
  const credential = await peerStore.getWorkspaceCredential(doc.id)
  const grant = credential?.localGrant as WorkspaceGrant | undefined
  const accessEpoch = profile.identity.personId === currentOwner.personId
    ? currentEpoch : grant?.payload.accessEpoch ?? currentEpoch
  const saved = previous ? JSON.parse(previous.configuration) as WorkspaceEngineConfiguration : undefined
  const config = JSON.stringify({ ...saved, ...configuration(profile, accessEpoch),
    archiveAuthority: archiveAuthority ?? saved?.archiveAuthority })
  const snapshot = { ...controls, workspaceId: doc.id, expectedCurrentOwner: currentOwner, document: Array.from(bytes) }
  if (!previous && !baselines) return { authorityFingerprint: fingerprint, configuration: config,
    bytes: transition(config, { snapshot, proofs }, undefined, { type: "inspect" }) }
  const empty = { ...snapshot, document: [] }
  let checkpoint = previous ? transition(config, null, previous.bytes,
    { type: "dispatch", event: { type: "authority", snapshot: empty } })
    : transition(config, { empty }, undefined, { type: "inspect" })
  if (baselines) checkpoint = transition(config, null, checkpoint, { type: "dispatch", event: { type: "historyLineage", baselines } })
  const committed = transition(config, null, checkpoint, { type: "mergeSignedHistory", document: snapshot.document, proofs })
  return { authorityFingerprint: fingerprint, configuration: config, bytes: committed }
}

export async function refreshWorkspaceEngineAuthority(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  profile: LocalProfile, checkpoint: WorkspaceEngineCheckpoint, accessEpoch?: number) {
  const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile)
  const stored = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const { currentOwner, currentEpoch, ...controls } = authority
  const epoch = accessEpoch ?? (profile.identity.personId === currentOwner.personId ? currentEpoch : stored.localAccessEpoch)
  const config = JSON.stringify({ ...stored, ...configuration(profile, epoch),
    archiveAuthority: archiveAuthority ?? stored.archiveAuthority })
  if (checkpoint.authorityFingerprint === fingerprint && config === checkpoint.configuration) return
  const snapshot = { ...controls, workspaceId: doc.id, expectedCurrentOwner: currentOwner, document: [] }
  const result = evaluateWorkspaceCheckpoint(config, null, checkpoint.bytes,
    { type: "dispatch", event: { type: "authority", snapshot }, includeEditorDocument: true })
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return {
    checkpoint: { authorityFingerprint: fingerprint, configuration: config, bytes: result.checkpoint },
    document: Uint8Array.from(result.editorDocument),
  }
}

function transition(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  return evaluateWorkspaceCheckpoint(config, snapshot, checkpoint, request).checkpoint
}
