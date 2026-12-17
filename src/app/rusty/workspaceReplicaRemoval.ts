import { canonicalizeJson, sha256Base64Url, type LocalProfile } from "../../domain/identity"
import { readLocal, updateLocal } from "../../localDb"
import { withLocalStateWriteLock } from "../../localStateLock"
import type { BlindReplicaConfig } from "../../product-replica/config"
import type { useTincanban } from "../../state"
import { toRaw } from "vue"
import { readWorkspaceAdmission } from "../../storageJournal"
import { recordReplicaPreference } from "../identity/identityDevicePreferences"
import { privateReplicaBinding } from "./privateReplicaBinding"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { approveRustyScope } from "./rustyEnrollment"
import { assertReplicaCredentialsUnfrozen } from "./replicaCredentialFreezeState"
import { captureArchiveForReplicaRemoval, retainArchiveBeforeReplicaRemoval, verifyRetainedArchiveBeforeReplicaRemoval } from "./workspaceReplicaRemovalArchive"

type Capture = Awaited<ReturnType<typeof captureArchiveForReplicaRemoval>>
type Intent = { version: 1; owner: string; workspaceId: string; deviceId: string; certificate: string;
  config: BlindReplicaConfig; capture: Capture; recoveryId: string; retained: boolean; revoked: boolean }

function readRemovalIntent(raw: string, requested: BlindReplicaConfig, profile: LocalProfile): Intent {
  const owner = profile.identity.personId
  const intent = JSON.parse(raw) as Intent
  if (intent.version !== 1 || intent.owner !== owner || intent.workspaceId !== requested.workspaceId ||
      intent.deviceId !== profile.device.deviceId || intent.certificate !== profile.certificate.signature ||
      privateReplicaBinding(owner, intent.config) !== privateReplicaBinding(owner, { ...requested, preferenceRevision: intent.config.preferenceRevision }) ||
      typeof intent.retained !== "boolean" || typeof intent.revoked !== "boolean" || (intent.revoked && !intent.retained) || !intent.recoveryId || !intent.capture) {
    throw new Error("Saved Rusty removal intent does not match this connection")
  }
  return intent
}

/** A pinned, private removal record survives interrupted archive downloads and policy requests. */
export async function removeWorkspaceReplica(app: ReturnType<typeof useTincanban>, requested: BlindReplicaConfig,
  profile: LocalProfile, guard: () => void): Promise<BlindReplicaConfig[]> {
  if (requested.boardAccess) throw new Error("Only the board owner can remove its Rusty connection")
  const owner = profile.identity.personId
  const key = `tincanban.workspace-replica-removal.v1.${await sha256Base64Url(new TextEncoder().encode(canonicalizeJson([owner, requested.workspaceId, requested.scopeId])))}`
  return withLocalStateWriteLock(key, async () => {
    const checkIdentity = () => {
      guard()
      const current = app.getCurrentProfile()
      if (!current || current.identity.personId !== owner || current.device.deviceId !== profile.device.deviceId ||
          current.certificate.signature !== profile.certificate.signature) throw new Error("Identity changed during Rusty removal")
    }
    const assertConfig = async (intent: Intent) => {
      checkIdentity()
      await assertReplicaCredentialsUnfrozen(owner, intent.config)
      const configs = await getReplicaConfigurations(owner)
      const current = configs.filter(config => config.workspaceId === intent.workspaceId && config.scopeId === intent.config.scopeId)
      if (current.length !== 1 || privateReplicaBinding(owner, { ...current[0]!, preferenceRevision: intent.config.preferenceRevision }) !== privateReplicaBinding(owner, intent.config)) {
        throw new Error("Rusty removal credentials changed")
      }
      const revision = await readWorkspaceAdmission(intent.workspaceId)
      if (!revision || revision.revision !== intent.capture.checkpointRevision ||
          revision.authorityFingerprint !== intent.capture.authorityFingerprint) throw new Error("Workspace archive checkpoint changed")
      checkIdentity()
    }
    const raw = await readLocal(key)
    let intent: Intent
    if (raw) {
      intent = readRemovalIntent(raw, requested, profile)
    } else {
      if (requested.removalPending) throw new Error("Rusty removal is missing its original archive intent")
      checkIdentity()
      const config = structuredClone(toRaw(requested))
      const capture = await captureArchiveForReplicaRemoval({ app, config, ensureCurrent: checkIdentity })
      checkIdentity()
      intent = { version: 1, owner, workspaceId: config.workspaceId, deviceId: profile.device.deviceId,
        certificate: profile.certificate.signature, config, capture, recoveryId: crypto.randomUUID(), retained: false, revoked: false }
      await assertConfig(intent)
      await updateLocal(key, previous => {
        checkIdentity()
        if (previous !== null) throw new Error("Rusty removal intent already exists")
        return JSON.stringify(intent)
      })
    }
    if (!intent.revoked) await assertConfig(intent)
    if (!intent.revoked) {
      const current = (await getReplicaConfigurations(owner)).find(config => config.workspaceId === intent.workspaceId && config.scopeId === intent.config.scopeId)
      if (!current) throw new Error("Rusty removal credentials disappeared")
      if (!current.removalPending) {
        await recordReplicaPreference(owner, { ...current, removalPending: true }, false, privateReplicaBinding(owner, current))
        await assertConfig(intent)
      }
    }
    if (!intent.retained) {
      await retainArchiveBeforeReplicaRemoval({ app, config: intent.config, capture: intent.capture, recoveryId: intent.recoveryId,
        ensureCurrent: async () => assertConfig(intent), guard: checkIdentity })
      await assertConfig(intent)
      intent = { ...intent, retained: true }
      await updateLocal(key, () => { checkIdentity(); return JSON.stringify(intent) })
    } else {
      // Retention already verified fresh writes. Recheck persisted bytes only on resume.
      await verifyRetainedArchiveBeforeReplicaRemoval({ app, config: intent.config, capture: intent.capture, recoveryId: intent.recoveryId, guard: checkIdentity })
    }
    if (!intent.revoked) {
      await approveRustyScope(intent.config, profile, true, { scopePurpose: "workspace", expectedPolicyRevision: intent.config.policyRevision,
        requireExactRetry: true, ensureCurrent: async () => assertConfig(intent), confirmed: async () => {
          intent = { ...intent, revoked: true }
          await updateLocal(key, () => { checkIdentity(); return JSON.stringify(intent) })
        } })
      if (!intent.revoked) throw new Error("Rusty revocation was not durably confirmed")
    }
    const current = (await getReplicaConfigurations(owner)).find(config => config.workspaceId === intent.workspaceId && config.scopeId === intent.config.scopeId)
    if (current) {
      await assertConfig(intent)
      await recordReplicaPreference(owner, current, true, privateReplicaBinding(owner, current))
    }
    checkIdentity()
    return getReplicaConfigurations(owner)
  })
}
