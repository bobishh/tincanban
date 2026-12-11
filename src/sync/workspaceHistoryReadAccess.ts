import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import type { useTincanban } from "../state"
import type { BlindReplicaConfig } from "../product-replica/config"
import { readWorkspaceSigningAuthority } from "./changeAuthorization"
import { createRustyIdentityProfileScopeFetcher, ensureRustyWorkspaceScopeAuthority, principalForBoardStorageAccess } from "./rustyIdentityTransport"
import { assertParticipantStorageAccess } from "./workspaceRustyGuard"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { getPrivateReplicaProgress, privateReplicaBinding } from "./privateReplicaRepository"
import { readAuthorizedWorkspaceAuthority, type WorkspaceSigningPorts } from "./workspaceSigning"
import type { WorkspaceDocumentV2 } from "../domain/model"

type HistoryReadDocument = Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">

export async function createWorkspaceArchiveReadGuard(doc: HistoryReadDocument, profile: LocalProfile, ensureCurrent: () => void,
  ports: WorkspaceSigningPorts<HistoryReadDocument>) {
  const authorize = async () => {
    ensureCurrent()
    const read = () => readAuthorizedWorkspaceAuthority(doc, profile, "history-recovery-read", ports)
    try { return await read() }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "Workspace signing authority changed") throw error
      return await read()
    } finally { ensureCurrent() }
  }
  const initial = await authorize()
  const scopeGenesis = initial?.scopeAuthoritySnapshot?.genesis
  const genesisBinding = canonicalizeJson(scopeGenesis ?? null)
  let authorityRevision = ports.authorityFingerprint(initial)
  const guard = async () => {
    const current = await authorize()
    if (canonicalizeJson(current?.scopeAuthoritySnapshot?.genesis ?? null) !== genesisBinding) {
      throw new Error("Workspace signing authority changed")
    }
    authorityRevision = ports.authorityFingerprint(current)
  }
  return {
    scopeGenesis,
    guard,
    guardSource: async () => {
      ensureCurrent()
      const stored = await ports.readAuthority()
      ensureCurrent()
      // Recheck the live role if peers publish new policy or certificate evidence.
      if (stored.invalid || ports.authorityFingerprint(stored.authority) !== authorityRevision) await guard()
    },
  }
}

/** Bind each old archive download to the original connection and the current signed workspace authority. */
export function createWorkspaceArchiveDownloader(app: ReturnType<typeof useTincanban>, profile: LocalProfile,
  workspaceId: string, ensureCurrent: () => void, guard: () => Promise<void>,
  removing?: Pick<BlindReplicaConfig, "origin" | "scopeId">) {
  const personId = profile.identity.personId
  const remotes = new Map<string, ReturnType<typeof createArchiveRemote>>()
  return async (source: BlindReplicaConfig, id: string) => {
    const available = removing ? source.scopeId === removing.scopeId && source.origin === removing.origin : !source.removalPending
    if (source.workspaceId !== workspaceId || !available) throw new Error("Archived history belongs to another workspace")
    const binding = privateReplicaBinding(personId, source)
    let remote = remotes.get(binding)
    if (!remote) {
      remote = createArchiveRemote(source, { fetch: archiveScopeFetch(app, profile, source, ensureCurrent), ensureCurrent: async () => {
        await guard()
        await getPrivateReplicaProgress(personId, source)
        ensureCurrent()
      } })
      remotes.set(binding, remote)
    }
    return remote.download(id)
  }
}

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
