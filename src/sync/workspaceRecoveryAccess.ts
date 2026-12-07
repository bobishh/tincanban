import { WasmStateCore } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { canonicalizeJson } from "../domain/identity"
import type { StoredWorkspaceSnapshot } from "../storageJournal"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica"
import { validateWorkspaceAuthority, validateWorkspaceCredential, type WorkspaceAuthorityRecord, type WorkspaceMeshCredential } from "./peerStore"
import type { WorkspaceHistoryRecoveryAdmission, WorkspaceRecoveryCurrentAuthority } from "./workspaceHistoryRecoveryAdmission"

type OwnerHistoryEntry = { personId: string; publicKey: string; certificates: unknown[] }
const recoveryPolicy = WasmStateCore as unknown as {
  hasAuthorityConflict(value: unknown): boolean
  validateScopeAuthority(value: unknown, now: number): { scopeId: string; controller: { personId: string; publicKey: string } }
}

function recoveredOwnerHistory(recovered: WorkspaceWriteAuthorityEvidence, current: WorkspaceAuthorityRecord | WorkspaceMeshCredential | null): OwnerHistoryEntry[] {
  const identities: OwnerHistoryEntry[] = [recovered.genesisOwner, recovered.currentOwner,
    ...(current ? [{ personId: current.ownerPersonId, publicKey: current.ownerPublicKey, certificates: current.ownerCertificates }, ...(current.ownerHistory ?? [])] : []),
    ...recovered.ownershipTransfers.map(value => ({ personId: value.payload.toOwnerPersonId, publicKey: value.payload.toOwnerPublicKey,
      certificates: value.payload.toOwnerCertificates })),
    ...recovered.successionClaims.map(value => ({ personId: value.payload.toOwnerPersonId, publicKey: value.payload.toOwnerPublicKey,
      certificates: value.payload.toOwnerCertificates }))]
  const owners = new Map<string, OwnerHistoryEntry>()
  for (const identity of identities) {
    if (!identity.personId || !identity.publicKey || !Array.isArray(identity.certificates)) throw new Error("Recovered authority identity is malformed")
    const key = canonicalizeJson([identity.personId, identity.publicKey]), previous = owners.get(key)
    const certificates = new Map<string, unknown>()
    for (const certificate of [...(previous?.certificates ?? []), ...identity.certificates]) certificates.set(canonicalizeJson(certificate), certificate)
    owners.set(key, { personId: identity.personId, publicKey: identity.publicKey,
      certificates: [...certificates].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, certificate]) => certificate) })
  }
  return [...owners.values()].filter(owner => owner.personId !== recovered.currentOwner.personId || owner.publicKey !== recovered.currentOwner.publicKey)
    .sort((left, right) => canonicalizeJson([left.personId, left.publicKey]).localeCompare(canonicalizeJson([right.personId, right.publicKey])))
}

function recoveredCatalog(authority: WorkspaceWriteAuthorityEvidence) {
  return { ownershipTransfers: authority.ownershipTransfers, successionClaims: authority.successionClaims,
    revocations: authority.revocations, deviceRevocations: authority.deviceRevocations.map(value => ({ record: value.record, authority: value.signer })),
    departures: authority.departures }
}
/** Project freshly admitted control without restoring stale owners or replacing current transport secrets. */
export function recoveryProjectionAccess(admitted: Pick<WorkspaceHistoryRecoveryAdmission, "authority" | "scopeAuthoritySnapshot"> & {
  snapshot: Pick<StoredWorkspaceSnapshot, "workspaceId" | "savedAt">
},
  currentAuthority: WorkspaceRecoveryCurrentAuthority | null,
  backupControl: { authority: WorkspaceAuthorityRecord | null; credential: WorkspaceMeshCredential | null },
  currentCredential?: WorkspaceMeshCredential | null): { authority: WorkspaceAuthorityRecord; credential: WorkspaceMeshCredential | null } {
  const recovered = structuredClone(admitted.authority), workspaceId = admitted.snapshot.workspaceId
  const { current, connection, base } = projectionSources(currentAuthority, backupControl, currentCredential)
  assertProjectionWorkspace(workspaceId, base, connection)
  const ownerHistory = recoveredOwnerHistory(recovered, current)
  const catalog = recoveredCatalog(recovered)
  const authority: WorkspaceAuthorityRecord = { version: 1, workspaceId, genesisOwnerPersonId: recovered.genesisOwner.personId,
    ownerPersonId: recovered.currentOwner.personId, ownerPublicKey: recovered.currentOwner.publicKey,
    ownerCertificates: structuredClone(recovered.currentOwner.certificates), ownerHistory, epoch: recovered.currentEpoch,
    updatedAt: base?.updatedAt ?? admitted.snapshot.savedAt, catalog,
    ...(base?.localGrant ? { localGrant: structuredClone(base.localGrant) } : {}),
    ...(admitted.scopeAuthoritySnapshot ? { scopeAuthoritySnapshot: structuredClone(admitted.scopeAuthoritySnapshot) as WorkspaceAuthorityRecord["scopeAuthoritySnapshot"] } : {}) }
  validateProjectedAuthority(authority)
  const credential: WorkspaceMeshCredential | null = connection ? { ...structuredClone(authority), transportSecret: connection.transportSecret } : null
  if (credential) validateWorkspaceCredential(credential)
  return { authority, credential }
}
function projectionSources(currentAuthority: WorkspaceRecoveryCurrentAuthority | null,
  backupControl: { authority: WorkspaceAuthorityRecord | null; credential: WorkspaceMeshCredential | null },
  currentCredential?: WorkspaceMeshCredential | null) {
  const current = currentAuthority && !("genesisOwner" in currentAuthority) ? structuredClone(currentAuthority) : null
  const backup = structuredClone(backupControl), connection = structuredClone(currentCredential ?? backup.credential)
  return { current, connection, base: current ?? backup.authority ?? connection }
}
function assertProjectionWorkspace(workspaceId: string, base: WorkspaceAuthorityRecord | WorkspaceMeshCredential | null,
  connection: WorkspaceMeshCredential | null): void {
  if (base && base.workspaceId !== workspaceId || connection && connection.workspaceId !== workspaceId) throw new Error("Recovery access projection targets another workspace")
}
function validateProjectedAuthority(authority: WorkspaceAuthorityRecord): void {
  validateWorkspaceAuthority(authority)
  if (recoveryPolicy.hasAuthorityConflict(authority)) throw new Error("Recovered access projection contains conflicting signed authority")
  const snapshot = authority.scopeAuthoritySnapshot
  if (!snapshot) return
  const scope = recoveryPolicy.validateScopeAuthority(snapshot, 0)
  if (scope.controller.personId !== authority.ownerPersonId || scope.controller.publicKey !== authority.ownerPublicKey) {
    throw new Error("Recovered signed scope does not retain the current Owner")
  }
}
