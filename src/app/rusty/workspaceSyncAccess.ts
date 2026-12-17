import { toRaw } from "vue"
import type { BlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import type { useTincanban } from "../../state"
import type { BlindReplicaConfig } from "../../product-replica"
import { peerStore } from "../peer/peerStore"
import { recoverScopeAuthority } from "../peer/workspaceOwnershipScope"
import { workspaceMirrorScope } from "../../runtime/browserWorkspaceEngine"
import { assertReplicaCredentialsUnfrozen } from "./replicaCredentialFreezeState"
import { privateReplicaConfigurationKey } from "./privateReplicaBinding"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { assertParticipantStorageAccess } from "./workspaceRustyAccess"
import { assertWorkspaceReplicaPurpose } from "./replicaPurpose"
import { createRustyAuthorityPass, createRustyIdentityProfileScopeFetcher, readRustyOwnerWorkspaceScopeAuthority } from "./rustyIdentityTransport"

export async function ensureOwnedRustyWorkspaceAuthority(config: BlindReplicaConfig, profile: NonNullable<ReturnType<ReturnType<typeof useTincanban>["getCurrentProfile"]>>, guard: () => void) {
  if (config.boardAccess) return undefined
  const existing = await peerStore.getWorkspaceAuthority(config.workspaceId)
  if (existing?.scopeAuthoritySnapshot) return existing
  const accepted = await readRustyOwnerWorkspaceScopeAuthority(profile, config, guard)
  guard()
  return recoverScopeAuthority(peerStore, config.workspaceId, [accepted.snapshot], guard)
}

export async function workspaceSyncAccess(app: Pick<ReturnType<typeof useTincanban>, "getCurrentProfile">,
  selected: BlindReplicaConfig, guard: () => void) {
  const config = toRaw(selected)
  assertWorkspaceReplicaPurpose(config)
  guard()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during Rusty replication")
  const owner = profile.identity.personId
  const binding = privateReplicaConfigurationKey(config)
  const verified: { authority?: string } = {}
  const ensureCurrent = async () => {
    guard()
    await assertReplicaCredentialsUnfrozen(owner, config)
    const candidates = (await getReplicaConfigurations(owner)).filter(value => value.workspaceId === config.workspaceId && !value.removalPending)
    if (candidates.length !== 1 || privateReplicaConfigurationKey(candidates[0]!) !== binding) throw new Error("Workspace requires one current Rusty mirror")
    const current = app.getCurrentProfile()
    if (current?.identity.personId !== owner || current.device.deviceId !== profile.device.deviceId || current.certificate.signature !== profile.certificate.signature) {
      throw new Error("Identity changed during Rusty replication")
    }
    await assertParticipantStorageAccess(current, config, verified)
    guard()
  }
  const recover = () => ensureOwnedRustyWorkspaceAuthority(config, profile, guard)
  await ensureCurrent()
  const storedAuthority = await peerStore.getWorkspaceAuthority(config.workspaceId)
  const authority = storedAuthority?.scopeAuthoritySnapshot ? storedAuthority
    : await recover() ?? storedAuthority ?? await peerStore.getWorkspaceCredential(config.workspaceId)
  if (!authority) throw new Error("Workspace authority is unavailable")
  const pass = createRustyAuthorityPass()
  const fetch = createRustyIdentityProfileScopeFetcher({ access: config, profile, ensureCurrent, authorityPass: pass,
    recoverWorkspaceAuthority: async () => (await recover())?.scopeAuthoritySnapshot })
  const replacePrefix = config.boardAccess ? undefined : async (object: BlindObject, sequence: number, checkRevision: () => Promise<void>) => {
    const { discoverBlindKeeper } = await import("./rustyHttp")
    const service = await discoverBlindKeeper(config.origin)
    if (service.snapshotCheckpoints !== 1) return
    const { prepareBlindCheckpoint, submitBlindCheckpoint } = await import("./blindCheckpoint")
    const check = async () => { await ensureCurrent(); await checkRevision() }
    const request = await prepareBlindCheckpoint(config, object, sequence, profile, { ensureCurrent: check }, service)
    await check()
    await submitBlindCheckpoint(config, request, fetch)
  }
  return { profile, authority, ensureCurrent, run: pass.run, mirror: workspaceMirrorScope(config), rusty: { access: config, fetch, replacePrefix } }
}
