import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import type { useTincanban } from "../state"
import type { BlindReplicaConfig } from "../product-replica/config"
import { readWorkspaceSigningAuthority } from "./changeAuthorization"
import { createRustyIdentityProfileScopeFetcher, ensureRustyWorkspaceScopeAuthority, principalForBoardStorageAccess } from "./rustyIdentityTransport"
import { assertParticipantStorageAccess } from "./workspaceRustyGuard"

/** Reading archived objects uses the current registered authority and the exact saved scope. */
export function archiveScopeFetch(app: ReturnType<typeof useTincanban>, profile: LocalProfile,
  config: BlindReplicaConfig, ensureCurrent: () => void, checkScope?: (scope: unknown) => void) {
  return createRustyIdentityProfileScopeFetcher({ access: config, profile, principal: principalForBoardStorageAccess(config.boardAccess), ensureCurrent: async () => {
    ensureCurrent()
    if (config.boardAccess) await assertParticipantStorageAccess(app, config)
    ensureCurrent()
  }, workspace: { workspaceId: config.workspaceId, authorityIsReadOnly: () => true, scopeAuthority: async () => {
    if (config.boardAccess) return config.boardAccess.principalGrant?.payload.scopeAuthority
    const stored = await readWorkspaceSigningAuthority(config.workspaceId)
    if (stored.invalid || !stored.authority?.scopeAuthoritySnapshot) throw new Error("Archived history requires the admitted workspace authority")
    checkScope?.(stored.authority.scopeAuthoritySnapshot)
    return stored.authority.scopeAuthoritySnapshot
  } } })
}

/** Publish authority once per upload. The storage service still authorizes each signed archive request. */
export async function prepareArchiveScopeUpload(app: ReturnType<typeof useTincanban>, profile: LocalProfile, config: BlindReplicaConfig,
  scopeAuthority: unknown, ensureCurrent: () => void, guard: () => Promise<void>) {
  const expected = canonicalizeJson(scopeAuthority)
  const published = await ensureRustyWorkspaceScopeAuthority(profile, config, scopeAuthority, guard)
  await guard()
  if (published.controllerPersonId !== profile.identity.personId || published.controllerPublicKey !== profile.identity.publicKey) {
    throw new Error("Workspace controller changed during history backup")
  }
  return archiveScopeFetch(app, profile, config, ensureCurrent, scope => {
    if (canonicalizeJson(scope) !== expected) throw new Error("Workspace authority changed during history backup")
  })
}
