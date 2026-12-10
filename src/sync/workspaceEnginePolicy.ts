import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceGrant } from "../domain/model"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica"
import type { WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspace } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"

export type WorkspaceEngineConfiguration = {
  localPerson: string
  localDevice: string
  localAccessEpoch: number
  mirror?: { scopeId: string; keyEpoch: number; key: number[]; history: Record<string, number[][]> }
  archiveAuthority?: unknown
}

export function readWorkspaceEngineDocument(checkpoint: WorkspaceEngineCheckpoint): Uint8Array {
  const result = evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditor" })
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return Uint8Array.from(result.editorDocument)
}

type EngineIdentity = Pick<LocalProfile, "identity" | "certificate">

export function workspaceEngineIdentityConfiguration(profile: EngineIdentity, accessEpoch: number) {
  return { localPerson: profile.identity.personId, localDevice: profile.certificate.payload.deviceId, localAccessEpoch: accessEpoch }
}

export function admitWorkspaceEngineBootstrap(input: {
  workspaceId: string; document: Uint8Array; profile: EngineIdentity; proofs: WorkspaceChangeAuthorization[]
  authority: WorkspaceWriteAuthorityEvidence; archiveAuthority?: unknown; fingerprint: string; grant?: WorkspaceGrant
  previous?: WorkspaceEngineCheckpoint; baselines?: WorkspaceHistoryBaseline[]
}): WorkspaceEngineCheckpoint {
  const { workspaceId, document, profile, proofs, authority, archiveAuthority, fingerprint, grant, previous, baselines } = input
  const { currentOwner, currentEpoch, ...controls } = authority
  const accessEpoch = profile.identity.personId === currentOwner.personId
    ? currentEpoch : grant?.payload.accessEpoch ?? currentEpoch
  const saved = previous ? JSON.parse(previous.configuration) as WorkspaceEngineConfiguration : undefined
  const config = JSON.stringify({ ...saved, ...workspaceEngineIdentityConfiguration(profile, accessEpoch),
    archiveAuthority: archiveAuthority ?? saved?.archiveAuthority })
  const snapshot = { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document: Array.from(document) }
  if (!previous && !baselines) return { authorityFingerprint: fingerprint, configuration: config,
    bytes: transition(config, { snapshot, proofs }, undefined, { type: "inspect" }) }
  const empty = { ...snapshot, document: [] }
  let checkpoint = previous ? previous.authorityFingerprint === fingerprint && previous.configuration === config
    ? previous.bytes : transition(config, null, previous.bytes, { type: "dispatch", event: { type: "authority", snapshot: empty } })
    : transition(config, { empty }, undefined, { type: "inspect" })
  if (baselines) checkpoint = transition(config, null, checkpoint, { type: "dispatch", event: { type: "historyLineage", baselines } })
  const committed = transition(config, null, checkpoint, { type: "mergeSignedHistory", document: snapshot.document, proofs })
  return { authorityFingerprint: fingerprint, configuration: config, bytes: committed }
}

export function evaluateWorkspaceCheckpoint(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  const result = JSON.parse(evaluateWorkspace(config, JSON.stringify(snapshot), checkpoint, JSON.stringify(request),
    Date.now())) as { checkpoint: string; rejection?: string | null; editorDocument?: number[];
      editorProofs?: Array<Omit<WorkspaceChangeAuthorization, "ownerPublicKey" | "ownerCertificates">>;
      archiveSourceReady?: boolean }
  if (result.rejection) throw new Error(result.rejection)
  return result
}

function transition(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  return evaluateWorkspaceCheckpoint(config, snapshot, checkpoint, request).checkpoint
}
