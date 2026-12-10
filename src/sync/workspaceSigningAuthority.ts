import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { publicKeyId } from "../domain/identity"
import { peerStore, type WorkspaceAuthorityRecord, type WorkspaceMeshCredential } from "./peerStore"

export type StoredWorkspaceAuthority = WorkspaceMeshCredential | WorkspaceAuthorityRecord

export async function readWorkspaceSigningAuthority(workspaceId: string): Promise<{ authority: StoredWorkspaceAuthority | null; invalid: boolean }> {
  try {
    // Active transport credentials are replaceable connection state. Durable
    // authority records are the authorization source of truth, including
    // historical owner keys needed to validate an older legitimate grant.
    const authority = await peerStore.getWorkspaceAuthority(workspaceId)
    if (authority) return validateStoredAuthority(authority)
    return validateStoredAuthority(await peerStore.getWorkspaceCredential(workspaceId))
  } catch {
    return { authority: null, invalid: typeof indexedDB !== "undefined" }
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
