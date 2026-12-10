import { shallowRef, type Ref } from "vue"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { useTincanban } from "../state"
import { canonicalizeJson } from "../domain/identity"
import type { BlindReplicaConfig, IdentityReplicaConfig, PrivateReplicaConfig } from "../product-replica"
import type { PrivateReplicaConflictSummary } from "./privateReplicaRepository"
import type { ReplicaHealth } from "./replicationHealth"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"

type State = { configs: Ref<BlindReplicaConfig[]>; identityConfigs: Ref<IdentityReplicaConfig[]>;
  statuses: Ref<Record<string, ReplicaHealth>>; profileSetupErrors: Ref<Record<string, string>>; profilePermissionUpdates?: Ref<string[]>; deviceSyncIssues?: Ref<Record<string, string>>;
  preferenceConflicts?: Ref<PrivateReplicaConflictSummary[]>;
  attachmentCoverage?: Ref<Record<string, AttachmentCoverageStatus[]>> }
type Session = { identity: () => string; epoch: () => number; disposed: () => boolean }

/** Purpose-specific adapters share scheduling, while credentials and confirmation stay scoped. */
export function createPrivateReplicaRuntime(app: ReturnType<typeof useTincanban>, state: State, session: Session) {
  const replicas = new Map<string, { binding: string; sync: () => Promise<boolean | void> }>()
  const personId = () => app.getCurrentProfile()?.identity.personId ?? ""
  const current = (owner: string, epoch: number) => !session.disposed() && session.identity() === owner && personId() === owner && session.epoch() === epoch
  const profileBinding = () => {
    void app.docVersion.value
    const profile = app.ready.value ? app.getCurrentProfile() : undefined
    return profile ? canonicalizeJson([profile.identity.personId, profile.device.deviceId, profile.device.publicKey,
      profile.certificate.signature]) : ""
  }
  function captureSession(workspaceId?: string, owner = session.identity(), epoch = session.epoch()) {
    const profile = app.getCurrentProfile(), binding = profileBinding()
    return () => {
      if (!owner || !current(owner, epoch) || app.getCurrentProfile() !== profile || profileBinding() !== binding ||
          (workspaceId !== undefined && app.activeWorkspace.id !== workspaceId)) throw new Error("Identity changed or workspace switched. Retry.")
    }
  }
  async function fetchAttachment(workspaceId: string, descriptor: BlobDescriptor,
    fallback?: (descriptor: BlobDescriptor) => Promise<Uint8Array | undefined>): Promise<Uint8Array | undefined> {
    const requested = structuredClone(descriptor)
    const guard = captureSession(workspaceId)
    return import("./rustyAttachmentDelivery").then(module => module.fetchRustyAttachment(app, workspaceId, requested, guard, fallback))
  }
  async function reload(owner: string, epoch: number) {
    const knownOrigins = new Set([...state.configs.value, ...state.identityConfigs.value, ...(state.preferenceConflicts?.value ?? [])].map(value => value.origin))
    const module = await import("./privateReplicaFactory")
    const conflicts = shallowRef<PrivateReplicaConflictSummary[]>([])
    await module.reloadPrivateReplicas(owner, { ...state, preferenceConflicts: conflicts }, replicas, () => current(owner, epoch))
    if (!current(owner, epoch) || !state.preferenceConflicts) return
    const profile = app.getCurrentProfile()
    if (!profile || profile.identity.personId !== owner) return
    for (const value of [...state.configs.value, ...state.identityConfigs.value, ...conflicts.value]) knownOrigins.add(value.origin)
    const { readPendingRustyCredentialConflict } = await import("./replicaCredentialConflictWorkflow")
    const pending: PrivateReplicaConflictSummary[] = []
    for (const origin of knownOrigins) {
      const summary = await readPendingRustyCredentialConflict(profile, origin)
      if (!current(owner, epoch)) return
      if (summary) pending.push(summary)
    }
    if (!current(owner, epoch)) return
    state.preferenceConflicts.value = [...new Map([...conflicts.value, ...pending]
      .map(value => [`${value.origin}/${value.scopeId}`, value])).values()]
  }
  async function replica(config: PrivateReplicaConfig) {
    const owner = session.identity(), epoch = session.epoch(), guard = captureSession()
    guard()
    return import("./privateReplicaFactory").then(module => module.resolvePrivateReplica(app, config,
      { owner, epoch, guard, cache: replicas, attachmentCoverage: state.attachmentCoverage }))
  }
  async function provision(owner: string, epoch: number) {
    const guard = captureSession(undefined, owner, epoch)
    guard()
    return import("./privateReplicaFactory").then(module => module.provisionPrivateReplicas(app, state, guard, () => reload(owner, epoch)))
  }
  return { personId, profileBinding, captureSession, reload, replica, provision, fetchAttachment,
    clear: () => { replicas.clear() }, forget: (config: PrivateReplicaConfig, guard: () => void) => import("./privateReplicaFactory")
      .then(module => { guard(); module.forgetPrivateReplica(config, state, replicas) }) }
}
