import type { LocalProfile } from "../domain/identity"
import type { BlindReplicaConfig } from "../product-replica/config"
import { createRustyIdentityProfileScopeFetcher, principalForBoardStorageAccess, type RustyAuthorityPass } from "./rustyIdentityTransport"
import { ensureOwnedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import { peerStore } from "./peerStore"

export function workspaceRustyFetcher(config: BlindReplicaConfig, profile: LocalProfile,
  ensureCurrent: () => void | Promise<void>, authorityPass?: RustyAuthorityPass) {
  let readOnlyRemoteScopeAuthority = false
  return createRustyIdentityProfileScopeFetcher({ access: config, profile, ensureCurrent, authorityPass,
    principal: principalForBoardStorageAccess(config.boardAccess),
    workspace: { workspaceId: config.workspaceId, scopeAuthority: async () => {
      await ensureCurrent()
      if (config.boardAccess) {
        const snapshot = config.boardAccess.principalGrant?.payload.scopeAuthority
        if (!snapshot) throw new Error("Verified participant scope authority is required before Rusty access")
        return snapshot
      }
      const stored = await peerStore.getWorkspaceAuthority(config.workspaceId) ?? await peerStore.getWorkspaceCredential(config.workspaceId)
      await ensureCurrent()
      const snapshot = (stored as { scopeAuthoritySnapshot?: unknown } | null)?.scopeAuthoritySnapshot
      if (snapshot) {
        readOnlyRemoteScopeAuthority = false
        return snapshot
      }
      const remote = await ensureOwnedRustyWorkspaceAuthority(config, profile, ensureCurrent)
      await ensureCurrent()
      readOnlyRemoteScopeAuthority = true
      if (!remote?.scopeAuthoritySnapshot) throw new Error("Rusty workspace authority is unavailable")
      return remote.scopeAuthoritySnapshot
    }, authorityIsReadOnly: () => readOnlyRemoteScopeAuthority } })
}
