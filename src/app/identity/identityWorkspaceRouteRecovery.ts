import { canonicalizeJson, type LocalProfile } from "../../domain/identity"
import type { LocalStatePlan } from "../../localDb"
import type { WorkspaceGrant } from "../../domain/model"
import type { MeshWorkspaceEnvelope } from "../peer/workspaceConnectionState"
import type { IdentityDeviceComponent } from "./identityDeviceStateCodec"
import { peerStore, type PeerStore, type WorkspaceMeshCredential } from "../peer/peerStore"
import type { OwnerReconnectPort } from "../peer/ownerReconnectPort"
import { readWorkspaceParticipantGrant } from "../peer/workspaceParticipants"
import type { RouteOperation, RouteResults, WorkspaceRouteRecovery, WorkspaceRouteManifest } from "./identityWorkspaceRouteWorkerContract"

async function runIdentityWorkspaceRoutes<Request extends RouteOperation>(operation: Request,
  store: PeerStore = peerStore): Promise<RouteResults[Request["kind"]]> {
  if (typeof window === "undefined") {
    const { processIdentityWorkspaceRoutes } = await import("./identityWorkspaceRouteCatalog")
    return structuredClone(await processIdentityWorkspaceRoutes(operation, store)) as RouteResults[Request["kind"]]
  }
  const { runWorkspaceIdentityRoutes } = await import("../../runtime/workspaceDocumentWorkerClient")
  return runWorkspaceIdentityRoutes(operation, store === peerStore ? undefined : store.databaseName)
}

export async function warmIdentityWorkspaceRoutes(): Promise<void> {
  await runIdentityWorkspaceRoutes({ kind: "warm" })
}

export { isIdentityWorkspaceRouteRecoveryComponent } from "./identityWorkspaceRouteWorkerContract"
export type { WorkspaceRouteRecovery } from "./identityWorkspaceRouteWorkerContract"

export class WorkspaceConnectionConflict extends Error {
  constructor(readonly workspaceId: string) {
    super("Saved connections for this board use different keys.")
    this.name = "WorkspaceConnectionConflict"
  }
}

function routeIdentity(profile: LocalProfile) {
  return { personId: profile.identity.personId, publicKey: profile.identity.publicKey, deviceId: profile.device.deviceId }
}

export function identityWorkspaceRouteRecoveryComponent(value: WorkspaceRouteRecovery): Promise<IdentityDeviceComponent> {
  return runIdentityWorkspaceRoutes({ kind: "pack", value })
}

export function readIdentityWorkspaceRouteRecovery(personId: string): Promise<WorkspaceRouteRecovery> {
  return runIdentityWorkspaceRoutes({ kind: "read", personId })
}

export function captureWorkspaceRouteEnvelopes(store: PeerStore, workspaceIds: string[], profile: LocalProfile,
  options: { skipUnavailable?: boolean } = {}): Promise<MeshWorkspaceEnvelope[]> {
  return runIdentityWorkspaceRoutes({ kind: "envelopes", workspaceIds, profile: routeIdentity(profile), options }, store)
}

export function captureIdentityWorkspaceRouteRecovery(store: PeerStore, workspaceIds: string[], profile: LocalProfile): Promise<WorkspaceRouteRecovery> {
  return runIdentityWorkspaceRoutes({ kind: "capture", workspaceIds, profile: routeIdentity(profile) }, store)
}

export function readIdentityWorkspaceRouteRevision(workspaceIds: string[], profile: LocalProfile): Promise<string> {
  return runIdentityWorkspaceRoutes({ kind: "revision", workspaceIds, profile: routeIdentity(profile) })
}

export function readIdentityWorkspaceRouteRecoveryComponent(manifest: WorkspaceRouteManifest): Promise<WorkspaceRouteRecovery> {
  return runIdentityWorkspaceRoutes({ kind: "component", manifest })
}

export function planIdentityWorkspaceRouteRecoveryImport(manifest: WorkspaceRouteManifest): Promise<LocalStatePlan> {
  return runIdentityWorkspaceRoutes({ kind: "import", manifest })
}

export function exportIdentityWorkspaceRouteRecovery(personId: string, workspaceIds?: string[]): Promise<Record<string, IdentityDeviceComponent>> {
  return runIdentityWorkspaceRoutes({ kind: "export", personId, workspaceIds })
}

/** Admit one pending envelope through the current SDK invitation checkpoint. */
type WorkspaceRouteRestore = {
  mesh: Pick<OwnerReconnectPort, "prepareInvitation">
  envelopes: MeshWorkspaceEnvelope[]
  profile: LocalProfile
  readCredential: (workspaceId: string) => Promise<WorkspaceMeshCredential | null>
}

async function recoveryGrant(input: WorkspaceRouteRestore, workspaceId: string,
  envelope: MeshWorkspaceEnvelope): Promise<WorkspaceGrant | undefined> {
  const existing = await readWorkspaceParticipantGrant(workspaceId, input.profile.identity.personId)
  if (existing || envelope.ownerPersonId === input.profile.identity.personId) return existing
  return envelope.peers.find(peer => peer.grant?.payload.personId === input.profile.identity.personId)?.grant as WorkspaceGrant | undefined
}

async function validateRecoveryEnvelope(input: WorkspaceRouteRestore, workspaceId: string, envelope: MeshWorkspaceEnvelope) {
  const grant = await recoveryGrant(input, workspaceId, envelope)
  // Archived contacts can supply a grant. Restore only the credential and its signed
  // authority here. Pairing uses a fresh host route and verifies live peers separately.
  const invitation = await input.mesh.prepareInvitation([{ ...envelope, peers: [] }], [workspaceId], input.profile, grant ? [grant] : [])
  const snapshot = envelope.scopeAuthoritySnapshot
  return { invitation, transportSecret: envelope.transportSecret,
    authorityKey: canonicalizeJson([envelope.ownerPersonId, envelope.ownerPublicKey, snapshot ?? null]) }
}

async function restoreWorkspaceRoutes(input: WorkspaceRouteRestore, workspaceId: string,
  candidates: MeshWorkspaceEnvelope[]): Promise<void> {
  if (!candidates.length) return
  const existing = await input.readCredential(workspaceId)
  const admitted: Awaited<ReturnType<typeof validateRecoveryEnvelope>>[] = []
  const rejected: unknown[] = []
  for (const envelope of candidates) {
    try { admitted.push(await validateRecoveryEnvelope(input, workspaceId, envelope)) }
    catch (error) { rejected.push(error) }
  }
  if (!admitted.length) {
    if (rejected.length === 1) throw rejected[0]
    throw new AggregateError(rejected, "No saved workspace route has verifiable active authority")
  }
  const compatible = existing ? admitted.filter(item => item.transportSecret === existing.transportSecret) : admitted
  const [first] = compatible
  if (!first) throw new Error("Saved workspace route uses a different transport secret than this device's current credential")
  if (compatible.some(item => item.authorityKey !== first.authorityKey)) {
    throw new Error("Multiple saved workspace authorities remain pending explicit resolution")
  }
  if (compatible.some(item => item.transportSecret !== first.transportSecret)) throw new WorkspaceConnectionConflict(workspaceId)
  await first.invitation.install()
}

export async function restoreIdentityWorkspaceRoutes(input: WorkspaceRouteRestore & { workspaceIds: string[] }): Promise<void> {
  if (new Set(input.workspaceIds).size !== input.workspaceIds.length || input.workspaceIds.some(id => !id)) {
    throw new Error("Invalid workspace route restore request")
  }
  const pending = await runIdentityWorkspaceRoutes({ kind: "normalize",
    value: { personId: input.profile.identity.personId, envelopes: input.envelopes } })
  for (const workspaceId of input.workspaceIds) {
    await restoreWorkspaceRoutes(input, workspaceId, pending.envelopes.filter(envelope => envelope.workspaceId === workspaceId))
  }
}
