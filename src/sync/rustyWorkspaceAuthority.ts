import type { LocalProfile } from "../domain/identity"
import { peerStore, type WorkspaceAuthorityRecord } from "./peerStore"
import type { BlindReplicaConfig } from "../product-replica/config"
import { recoverScopeAuthority } from "./durableMeshOwnershipScope"
import { readRustyOwnerWorkspaceScopeAuthority } from "./rustyIdentityTransport"

/** Bootstrap from Rusty's signed ledger, never from a catalog reference or the local profile alone. */
export async function ensureOwnedRustyWorkspaceAuthority(config: BlindReplicaConfig, profile: LocalProfile,
  ensureCurrent: () => void): Promise<WorkspaceAuthorityRecord | undefined> {
  if (config.boardAccess) return
  const existing = await peerStore.getWorkspaceAuthority(config.workspaceId)
  if (existing?.scopeAuthoritySnapshot) return existing
  const accepted = await readRustyOwnerWorkspaceScopeAuthority(profile, config, ensureCurrent)
  ensureCurrent()
  return recoverScopeAuthority(peerStore, config.workspaceId, [accepted.snapshot], ensureCurrent)
}
