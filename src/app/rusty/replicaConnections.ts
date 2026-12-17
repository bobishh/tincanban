import type { useTincanban } from "../../state"
import { discoverBlindKeeper } from "./rustyHttp"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { ensureRustyPersonPolicy } from "./rustyManagementClient"
import { ensureWorkspaceReplicaConnection } from "./workspaceReplicaConnection"
import { assertReplicaCredentialsUnfrozen } from "./replicaCredentialFreeze"
import { requireIdentityAuthorityView } from "../identity/identityAuthorityStore"
import { readIdentityRustyServicePin } from "../identity/identityRustyServiceCatalog"
import { registerLocalWorkspaceOwners } from "../peer/localWorkspaceOwnerRegistration"
import { readWorkspaceEngineCheckpoint } from "../../storageJournal"

/** Board setup is separate from the loop that schedules workspace and private identity replicas. */
export async function connectWorkspaceReplica(app: ReturnType<typeof useTincanban>, origin: string,
  workspaceId: string, ensureCurrent: () => void, options: { allowNewScopeAfterRemoval?: boolean } = {}): Promise<void> {
  ensureCurrent()
  const profile = app.getCurrentProfile()
  if (!profile || !profile.identity.personId) throw new Error("Identity unavailable")
  const owner = profile.identity.personId
  await assertReplicaCredentialsUnfrozen(owner, { origin })
  ensureCurrent()
  if (await app.getWorkspaceRole(workspaceId) !== "owner") throw new Error("Only the workspace owner can configure Rusty")
  const service = await discoverBlindKeeper(origin)
  const currentCopies = (await getReplicaConfigurations(owner)).filter(config => config.workspaceId === workspaceId)
  if (currentCopies.some(config => !config.removalPending && config.origin !== service.origin)) throw new Error("This board already has a Rusty mirror")
  await requireIdentityAuthorityView(profile.identity.personId)
  const servicePin = await readIdentityRustyServicePin(profile.identity.personId, service.origin, profile)
  if (!servicePin) throw new Error("Approve this Rusty service key in Identity before connecting it")
  if (servicePin.servicePublicKey !== service.servicePublicKey || servicePin.serviceId !== service.serviceId) {
    throw new Error("Rusty service key changed after Identity approval")
  }
  ensureCurrent()
  const current = app.getCurrentProfile()
  if (!current || current.identity.personId !== owner || current.device.deviceId !== profile.device.deviceId) throw new Error("Identity unavailable")
  if (!currentCopies.length) await detachUnconfiguredMirror(owner, workspaceId, ensureCurrent)
  const { ensureIdentityReplicaConnection } = await import("../identity/identityReplicaConnection")
  const allowNewScopeAfterRemoval = options.allowNewScopeAfterRemoval ?? true
  await ensureIdentityReplicaConnection(service, current, ensureCurrent, { allowNewScopeAfterRemoval })
  ensureCurrent()
  const config = await ensureWorkspaceReplicaConnection(service, workspaceId, current, ensureCurrent, { allowNewScopeAfterRemoval,
    beforeSetup: async () => {
      ensureCurrent()
      await ensureRustyPersonPolicy(service, current, service.personManagement === 1, { ensureCurrent, allowLegacyMigration: true })
      ensureCurrent()
    } })
  await registerLocalWorkspaceOwners(current, config, ensureCurrent)
  ensureCurrent()
}

async function detachUnconfiguredMirror(owner: string, workspaceId: string, guard: () => void) {
  if (typeof indexedDB === "undefined") return
  const saved = await readWorkspaceEngineCheckpoint(workspaceId)
  const scope = saved && (JSON.parse(saved.configuration) as { mirror?: { scopeId: string } }).mirror?.scopeId
  if (scope && !(await getReplicaConfigurations(owner)).some(config => config.workspaceId === workspaceId)) {
    // Local reset removes credentials independently of the signed workspace journal.
    const { detachBrowserWorkspaceMirror } = await import("../../runtime/browserWorkspaceEngine")
    await detachBrowserWorkspaceMirror(workspaceId, scope, guard)
  }
}
