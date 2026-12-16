import type { Context } from "@opentelemetry/api"
import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { captureIdentityProfile, type LocalProfile } from "./domain/identity"
import { exportDocumentAuthorizationBundle, importIncomingWorkspaceHistory } from "./sync/changeAuthorization"
import { mergeAuthorizationRecords, type WorkspaceChangeAuthorization } from "./sync/workspaceChangeProofStore"
import { checkStorageFailureHook, defaultStorage, WorkspaceRevisionConflict } from "./storage"
import { stateRuntime } from "./stateContext"
import { telemetryConfig } from "./sync/telemetryConfig"
import { assertClientReleaseWritable } from "./release/releaseCompatibility"
import { workspaceEditorHeads } from "./workspaceEditorDocument"
import type { WorkspaceView } from "./stateProjection"

export async function waitForWorkspaceAdmission(workspaceId: string): Promise<void> {
  await stateRuntime.workspaceAdmissionChecks.get(workspaceId)
}

/** Keep writes fenced until the newest check for a workspace completes. */
export function trackWorkspaceAdmission(workspaceId: string, checking: Promise<void>): Promise<void> {
  stateRuntime.workspaceAdmissionChecks.set(workspaceId, checking)
  void checking.then(() => {
    if (stateRuntime.workspaceAdmissionChecks.get(workspaceId) === checking) {
      stateRuntime.workspaceAdmissionChecks.delete(workspaceId)
    }
  }, () => {})
  return checking
}

/** Establish the checkpoint atomically with the first committed workspace snapshot. */
export async function initialWorkspaceAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  records: WorkspaceChangeAuthorization[]) {
  const bundle = await exportDocumentAuthorizationBundle(doc, profile)
  bundle.records = mergeAuthorizationRecords(bundle.records, records)
  const admitted = await importIncomingWorkspaceHistory(doc, bundle)
  if (admitted.pendingHashes.length || admitted.quarantinedHashes.length ||
      admitted.authorizedHeads.sort().join() !== Automerge.getHeads(doc).sort().join()) {
    throw new Error("Workspace genesis was not fully admitted")
  }
  return { bytes: admitted.rawBytes, decisions: admitted.decisions, authorizationEvidence: admitted.authorizationEvidence,
    admissionCheckpoint: admitted.admissionCheckpoint }
}

export async function reclassifyStoredWorkspace(workspaceId: string, storage = defaultStorage, diagnosticContext?: Context,
  editor = stateRuntime.activeDoc?.id === workspaceId ? stateRuntime.activeDoc : undefined): Promise<{
  present: boolean; doc?: Automerge.Doc<WorkspaceDocumentV2>; changed: boolean; view?: WorkspaceView
}> {
  const profile = stateRuntime.currentProfile
  if (typeof window === "undefined") {
    const { reclassifyNativeWorkspace } = await import("./sync/workspaceStartupAdmission")
    const result = await reclassifyNativeWorkspace(workspaceId, storage, profile, { diagnostics: true, context: diagnosticContext })
    return { present: !!result.doc, doc: result.doc, changed: result.changed }
  }
  const { reclassifyStoredWorkspaceInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  const ensureCurrent = () => {
    const current = stateRuntime.currentProfile
    // Refreshing display information can replace the profile object during approval.
    if (current?.identity.personId !== profile?.identity.personId || current?.device.deviceId !== profile?.device.deviceId ||
        current?.certificate.signature !== profile?.certificate.signature) {
      throw new Error("Identity changed during workspace reclassification")
    }
  }
  const request = { workspaceId, profile: profile && captureIdentityProfile(profile),
    editorHeads: editor && workspaceEditorHeads(editor).sort(), diagnostics: telemetryConfig().enabled }
  for (let attempt = 0; attempt < 3; attempt++) {
    ensureCurrent()
    const result = await reclassifyStoredWorkspaceInWorker(request, (writing, purpose) => {
      ensureCurrent()
      if (purpose) assertClientReleaseWritable(purpose)
      if (writing) checkStorageFailureHook()
    }, diagnosticContext)
    if (result.present && !await storage.matchesEditorProjection(workspaceId, result.revision, result.heads)) continue
    ensureCurrent()
    const projection = result.projection
    const updated = projection && (projection.snapshot || projection.delta) &&
      (await import("./stateEditorUpdate")).applyEditorUpdate(editor, projection)
    return { present: result.present, changed: result.changed, ...updated }
  }
  throw new WorkspaceRevisionConflict()
}

export function sameWorkspaceHeads(left: Automerge.Doc<WorkspaceDocumentV2>, right: Automerge.Doc<WorkspaceDocumentV2>): boolean {
  return workspaceEditorHeads(left).sort().join() === workspaceEditorHeads(right).sort().join()
}
