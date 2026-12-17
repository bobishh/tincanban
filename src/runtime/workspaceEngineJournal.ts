import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceGrant } from "@meta-uber/mesh-workspace"
import type { WorkspaceTransactionContext } from "../storage"
import type { WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspaceCheckpoint, evaluateWorkspaceCheckpointInWorker, workspaceCheckpointProjection, workspaceEngineIdentityConfiguration,
  type WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"
import { localWorkspaceAdmissionAuthority, workspaceAuthoritySnapshot } from "./changeAuthorization"
import { matchesWorkspaceAdmissionAuthority, scopeAuthorityFingerprint } from "./authorityFingerprint"
import type { WorkspaceChangeAuthorization } from "../product-replica/workspaceAuthorizationRecords"

export async function initializeWorkspaceEngine(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  proofs: WorkspaceChangeAuthorization[]): Promise<WorkspaceEngineCheckpoint> {
  if (typeof window === "undefined") {
    const { authority, archiveAuthority, fingerprint } = await localWorkspaceAdmissionAuthority(doc)
    const { currentEpoch } = authority
    const config = JSON.stringify({ ...workspaceEngineIdentityConfiguration(profile, currentEpoch), archiveAuthority })
    const empty = Automerge.init<WorkspaceDocumentV2>()
    try {
      const changes = Automerge.getChanges(empty, doc)
      if (changes.length !== 1 || proofs.length !== 1) throw new Error("Workspace genesis requires one signed change")
      const { snapshot } = workspaceAuthoritySnapshot(doc.id, authority, Array.from(Automerge.save(empty)))
      const { checkpoint, reviewPending } = evaluateWorkspaceCheckpoint(config, snapshot, undefined,
        { type: "commitSignedChange", change: Array.from(changes[0]!), proof: proofs[0] })
      return { bytes: checkpoint, configuration: config, authorityFingerprint: fingerprint, reviewPending }
    } finally {
      Automerge.free(empty)
    }
  }
  throw new Error("Workspace journal creation requires a worker")
}

export async function advanceWorkspaceEngine(transaction: WorkspaceTransactionContext, doc: WorkspaceDocumentV2,
  profile: LocalProfile, change: Uint8Array, authorizations: WorkspaceChangeAuthorization[]) {
  const checkpoint = (await transaction.readEngineRevision())?.workspaceEngine
  if (!checkpoint) throw new Error("Workspace command requires an engine checkpoint")
  const [proof] = authorizations
  if (authorizations.length !== 1 || !proof) throw new Error("Workspace command requires one authorization")
  const { fingerprint } = await localWorkspaceAdmissionAuthority(doc)
  if (!matchesWorkspaceAdmissionAuthority(checkpoint.authorityFingerprint, fingerprint)) {
    throw new Error("Workspace authority changed. Reconnect and retry.")
  }
  const current = checkpoint
  const result = evaluateWorkspaceCheckpoint(current.configuration, null, current.bytes,
    { type: "commitSignedChange", change: Array.from(change), proof, includeEditorDocument: true })
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return {
    checkpoint: { ...current, bytes: result.checkpoint, reviewPending: result.reviewPending },
    document: Uint8Array.from(result.editorDocument), archiveRequired: result.archiveRequired,
  }
}

export async function refreshWorkspaceEngineAuthority(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  profile: LocalProfile, checkpoint: WorkspaceEngineCheckpoint,
  options: { accessEpoch?: number; verified?: Awaited<ReturnType<typeof localWorkspaceAdmissionAuthority>>
    reconnection?: { grant: WorkspaceGrant; binding: NonNullable<WorkspaceEngineConfiguration["localGrant"]> } } = {}) {
  const { authority, archiveAuthority, fingerprint } = options.verified ?? await localWorkspaceAdmissionAuthority(doc)
  const stored = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const { currentEpoch, snapshot } = workspaceAuthoritySnapshot(doc.id, authority)
  const reconnect = options.reconnection
  const epoch = reconnect?.binding.epoch ?? options.accessEpoch ?? (profile.identity.personId === authority.currentOwner.personId ? currentEpoch : stored.localAccessEpoch)
  const identity = workspaceEngineIdentityConfiguration(profile, epoch)
  const scope = archiveAuthority ?? stored.archiveAuthority
  if (sameWorkspaceAuthority(stored, identity, scope) &&
      matchesWorkspaceAdmissionAuthority(checkpoint.authorityFingerprint, fingerprint)) return
  const localGrant = identity.localPerson === authority.currentOwner.personId ? null : reconnect?.binding ?? stored.localGrant
  const config = JSON.stringify({ ...stored, ...identity, localGrant, archiveAuthority: scope })
  const event = reconnect ? { type: "reconnectDevice", snapshot, previousDevice: stored.localDevice, grant: reconnect.grant }
    : { type: "authority", snapshot }
  const action = { type: "dispatch", event, includeEditorDocument: true }
  const result = typeof window === "undefined"
    ? evaluateWorkspaceCheckpoint(config, null, checkpoint.bytes, action)
    : await evaluateWorkspaceCheckpointInWorker(config, null, checkpoint.bytes, action)
  return {
    checkpoint: { authorityFingerprint: fingerprint, configuration: config, bytes: result.checkpoint, reviewPending: result.reviewPending },
    projection: workspaceCheckpointProjection(result),
  }
}

function sameWorkspaceAuthority(stored: WorkspaceEngineConfiguration,
  identity: ReturnType<typeof workspaceEngineIdentityConfiguration>, scope: unknown) {
  return stored.localPerson === identity.localPerson && stored.localDevice === identity.localDevice &&
    stored.localAccessEpoch === identity.localAccessEpoch &&
    scopeAuthorityFingerprint(stored.archiveAuthority) === scopeAuthorityFingerprint(scope)
}
