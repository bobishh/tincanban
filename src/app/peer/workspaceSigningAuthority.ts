import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { publicKeyId } from "../../domain/identity"
import type { WorkspaceWriteAuthorityEvidence } from "../../product-replica"
import type { WorkspaceAuthority, WorkspaceDeviceRevocation } from "./meshRecords"
import { peerStore, type WorkspaceAuthorityRecord, type WorkspaceMeshCredential } from "./peerStore"

export type StoredWorkspaceAuthority = WorkspaceMeshCredential | WorkspaceAuthorityRecord

export function workspaceAuthorityEvidence(authority: StoredWorkspaceAuthority | null,
  genesisOwnerPersonId: string): WorkspaceWriteAuthorityEvidence | undefined {
  if (!authority) return
  const currentOwner = { personId: authority.ownerPersonId, publicKey: authority.ownerPublicKey,
    certificates: authority.ownerCertificates } as WorkspaceAuthority
  const genesisOwner = [currentOwner, ...((authority.ownerHistory ?? []) as WorkspaceAuthority[])]
    .find(owner => owner.personId === genesisOwnerPersonId)
  if (!genesisOwner) return
  const catalog = (authority.catalog ?? {}) as Partial<Pick<WorkspaceWriteAuthorityEvidence,
    "ownershipTransfers" | "successionClaims" | "revocations" | "departures">> &
    { deviceRevocations?: WorkspaceDeviceRevocation[]; breakGlassClaims?: unknown[] }
  if (catalog.breakGlassClaims?.length) throw new Error("Break-glass authority is unsupported")
  return {
    genesisOwner, genesisEpoch: 1, currentOwner, currentEpoch: authority.epoch,
    ownershipTransfers: catalog.ownershipTransfers ?? [],
    successionClaims: catalog.successionClaims ?? [],
    revocations: catalog.revocations ?? [],
    deviceRevocations: (catalog.deviceRevocations ?? []).map(({ record, authority }) => ({ record, signer: authority })),
    departures: catalog.departures ?? [],
  }
}

export async function readWorkspaceSigningAuthority(workspaceId: string): Promise<{ authority: StoredWorkspaceAuthority | null; invalid: boolean }> {
  if (typeof indexedDB === "undefined") return { authority: null, invalid: true }
  try {
    // Active transport credentials are replaceable connection state. Durable
    // authority records are the authorization source of truth, including
    // historical owner keys needed to validate an older legitimate grant.
    return validateStoredAuthority(await peerStore.getWorkspaceAuthority(workspaceId))
  } catch {
    return { authority: null, invalid: true }
  }
}

/** Invalid durable authority is a read-only state, not permission to replay raw history. */
export async function workspaceAuthorityIsInvalid(workspaceId: string): Promise<boolean> {
  return (await readWorkspaceSigningAuthority(workspaceId)).invalid
}

async function validateStoredAuthority(authority: StoredWorkspaceAuthority | null): Promise<{ authority: StoredWorkspaceAuthority | null; invalid: boolean }> {
  if (!authority) return { authority: null, invalid: false }
  // Never treat historical keys as a repair path for a malformed current
  // authority. That would let a locally forged owner record retain editor
  // privileges through an older, valid owner grant.
  try {
    if (await publicKeyId(authority.ownerPublicKey) !== authority.ownerPersonId)
      return { authority: null, invalid: true }
    const scope = authority.scopeAuthoritySnapshot
    if (scope) {
      const validated = meshRustRuntime().state.validateScopeAuthority(scope, Date.now()) as {
        scopeId: string; controller: { personId: string; publicKey: string }
      }
      if (validated.scopeId !== authority.workspaceId || validated.controller.personId !== authority.ownerPersonId ||
        validated.controller.publicKey !== authority.ownerPublicKey) return { authority: null, invalid: true }
    }
  } catch {
    return { authority: null, invalid: true }
  }
  return { authority, invalid: false }
}
