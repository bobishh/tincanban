import type { WorkspaceWriteAuthorityEvidence } from "../product-replica/workspaceAdmission"
import type { LocalProfile } from "../domain/identity"
import type { StoredCausalEvidence, WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspace } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { WorkspaceChangeAuthorization } from "../product-replica/workspaceAuthorizationRecords"
import type { WorkspaceCheckpointProjection, WorkspaceHistoryBaseline, WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import { evaluateWorkspaceInWorker } from "./workspaceEngineWorkerClient"

type JournalProof = Omit<WorkspaceChangeAuthorization, "ownerPublicKey" | "ownerCertificates">

export type WorkspaceEngineConfiguration = {
  localPerson: string
  localDevice: string
  localAccessEpoch: number
  localGrant?: { hash: string; role: "owner" | "editor" | "visitor" | "automation"; epoch: number } | null
  mirror?: { scopeId: string; keyEpoch: number; servicePublicKey: string; policyRevision: number; key: number[]; history: Record<string, number[][]> }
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

export function evaluateWorkspaceCheckpoint(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  return readWorkspaceResult(evaluateWorkspace(config, JSON.stringify(snapshot), checkpoint, JSON.stringify(request), Date.now()))
}

export async function evaluateWorkspaceCheckpointInWorker(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  return readWorkspaceResult(await evaluateWorkspaceInWorker(config, JSON.stringify(snapshot), checkpoint, JSON.stringify(request), Date.now()))
}

function readWorkspaceResult(json: string) {
  const result = JSON.parse(json) as { checkpoint: string; rejection?: string | null; state?: unknown; editorDocument?: number[]; editorHeads?: string[]; archiveRequired?: boolean; historyBaselineId?: string | null;
      editorProofs?: JournalProof[]; departure?: { state: "pending" | "completed" } | null;
      historyLineage?: WorkspaceHistoryBaseline[]; peerRoutes?: WorkspaceMemberBundle[];
      recoveryDecisions?: StoredCausalEvidence["decisions"]; reviewPending?: boolean;
      recoveryAuthority?: { kind: "local-owner" | "member" | "retired-member"; workspaceId: string; personId: string; deviceId: string;
        authority: WorkspaceWriteAuthorityEvidence; grant?: unknown };
      reviewEvidence?: { rawDocument: number[]; admittedDocument: number[]; decisions: StoredCausalEvidence["decisions"] };
      mirror?: { archiveRoute?: string; hasConfirmedSnapshot: boolean; hasPendingWrites: boolean } | null }
  if (result.rejection) throw new Error(result.rejection)
  return result
}

export function workspaceCheckpointProjection(result: Pick<ReturnType<typeof evaluateWorkspaceCheckpoint>,
  "editorDocument" | "editorHeads" | "archiveRequired" | "state" | "historyBaselineId">): WorkspaceCheckpointProjection {
  if (!result.editorDocument || !result.editorHeads) throw new Error("Workspace policy did not provide the editable document")
  return { bytes: Uint8Array.from(result.editorDocument), heads: [...result.editorHeads].sort(),
    state: result.state, archiveRequired: result.archiveRequired, historyBaselineId: result.historyBaselineId ?? undefined }
}
