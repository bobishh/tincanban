import { defaultStorage } from "../storage"
import type { StoredWorkspaceRevision, WorkspaceEngineCheckpoint } from "../storageJournal"
import { canonicalizeJson, toBase64Url, type LocalProfile } from "../domain/identity"
import { resolveSigningContext, signWithContext, signingEvidence } from "../domain/signingContext"
import { defaultProofStore } from "../domain/proofs"
import { readWorkspaceRevisionRecord, openWorkspaceJournal } from "../storageJournal"
import { withWorkspaceMutation } from "../workspaceMutation"
import { localWorkspaceAdmissionAuthority, workspaceAuthoritySnapshot } from "./changeAuthorization"
import { evaluateWorkspaceCheckpointInWorker, workspaceCheckpointProjection } from "./workspaceEnginePolicy"
import { persistRuntimeCheckpoint } from "./workspaceCommit"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import type { WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"
import type { HistoryArchivePublication, coverWorkspaceHistory } from "./workspaceHistoryPublication"

/** Prepare and activate a local, owner-attested archive after retaining its original objects. */
export async function compactWorkspaceHistory(input: { workspaceId: string; profile: LocalProfile; transitionId: string;
  ensureCurrent(): void; publication?: HistoryArchivePublication }) {
  const { workspaceId, profile, transitionId, ensureCurrent, publication } = input
  if (!workspaceId || !/^[A-Za-z0-9_-]{20,64}$/.test(transitionId)) throw new Error("Invalid workspace archive transition")
  ensureCurrent()
  const first = await readWorkspaceRevisionRecord(workspaceId)
  if (!first?.workspaceEngine || first.recoveryPending || first.authorityIntent) throw new Error("Workspace checkpoint is unavailable for archiving")
  const checkpoint = publication ? await archiveCheckpoint(first.workspaceEngine, publication) : first.workspaceEngine
  const current = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectHistoryLineage" })
  const retry = await resumeArchive(input, checkpoint, current.historyLineage?.at(-1))
  if (retry) return retry
  const { ownerPersonId, heads, binding } = await archiveAuthority(first, profile)
  const authorityRevision = binding.fingerprint
  const certificates = [profile.certificate, ...await defaultProofStore.listCertificates()]
    .filter(certificate => certificate.payload.personId === profile.identity.personId)
  const signing = await resolveSigningContext({ profile, certificates, purpose: "workspace-history-baseline", domain: "MESH-HISTORY/1",
    binding: { workspaceId }, authorityRevision, current: async () => {
      ensureCurrent()
      await currentArchiveSource(first)
      const currentAuthority = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId })
      return { personId: profile.identity.personId, deviceId: profile.device.deviceId,
        authorityRevision: currentAuthority.fingerprint }
    } })
  const evidence = signingEvidence(signing)
  const { snapshot } = workspaceAuthoritySnapshot(workspaceId, binding.authority)
  const request = { snapshot,
    signer: { personId: profile.identity.personId, deviceId: profile.device.deviceId, certificates: evidence.certificates },
    heads: [...heads].sort(), previousBaselineId: current.historyBaselineId ?? null, transitionId, entityMap: "entities" }
  const { retainArchiveInWorker } = await import("./workspaceArchiveWorkerClient")
  const { result, objects } = await prepareArchive(input, checkpoint, request)
  const signed = await signWithContext(signing, result.proposal)
  const signedJson = new TextEncoder().encode(canonicalizeJson(signed))
  const baseline: WorkspaceHistoryBaseline = { signed: toBase64Url(signedJson), document: result.document, objects: {} }
  const verified = await retainArchiveInWorker({ personId: profile.identity.personId, workspaceId,
    baselineId: result.proposal.baselineId, baseline, objects }, ensureCurrent)
  const route = publication ? await coveredRoute(publication, current, verified) : undefined
  const activated = await withWorkspaceMutation(workspaceId, async () => {
    ensureCurrent()
    const latest = await currentArchiveSource(first)
    const evaluated = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, latest.workspaceEngine!.bytes, { type: "activateLocalArchive", baseline: verified, route })
    if (route && evaluated.mirror?.archiveRoute !== route) throw new Error("Covered archive mirror is unavailable")
    const { checkStorageFailureHook } = await import("../storage")
    const committed = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, latest.revision,
      { kind: "advance", bytes: evaluated.checkpoint, configuration: checkpoint.configuration,
        projection: workspaceCheckpointProjection(evaluated), reviewPending: evaluated.reviewPending,
        checkWrite: () => { ensureCurrent(); checkStorageFailureHook() } }, ensureCurrent)
    if (!committed.matched) throw new Error("Workspace changed during history archiving")
    return { baselineId: result.proposal.baselineId }
  })
  if (publication) await publishCoveredArchive(workspaceId, profile, activated.baselineId, publication, ensureCurrent)
  return activated
}

// Mirror acknowledgements can advance the journal during remote coverage. Activate on
// the latest checkpoint only while the signed document, credentials and review still match.
async function currentArchiveSource(first: StoredWorkspaceRevision) {
  if (await defaultStorage.readWorkspaceRevision(first.workspaceId) === first.revision) return first
  const latest = await readWorkspaceRevisionRecord(first.workspaceId)
  if (!latest?.workspaceEngine || latest.recoveryPending || latest.authorityIntent ||
      latest.projectionOwner !== first.projectionOwner || latest.recoveryId !== first.recoveryId ||
      latest.workspaceEngine.configuration !== first.workspaceEngine?.configuration ||
      latest.workspaceEngine.authorityFingerprint !== first.workspaceEngine.authorityFingerprint ||
      latest.workspaceEngine.reviewPending !== first.workspaceEngine.reviewPending ||
      latest.workspaceEngine.invitationId !== first.workspaceEngine.invitationId ||
      JSON.stringify(latest.editorHeads) !== JSON.stringify(first.editorHeads)) {
    throw new Error("Workspace changed during history archiving")
  }
  return latest
}

async function archiveCheckpoint(checkpoint: WorkspaceEngineCheckpoint, publication: HistoryArchivePublication) {
  const { workspaceMirrorScope, assertMirrorBinding } = await import("./browserWorkspaceEngine")
  const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const mirror = workspaceMirrorScope(publication.config)
  if (config.mirror) {
    assertMirrorBinding(config.mirror, mirror)
    if (config.mirror.keyEpoch !== mirror.keyEpoch) throw new Error("Workspace mirror rekey is pending")
    return checkpoint
  }
  // First archive can precede the initial mirror sync. Only activation persists the binding.
  return { ...checkpoint, configuration: JSON.stringify({ ...config, mirror }) }
}

async function coveredRoute(publication: HistoryArchivePublication,
  current: Awaited<ReturnType<typeof evaluateWorkspaceCheckpointInWorker>>, baseline: WorkspaceHistoryBaseline) {
  await publication.ensureCurrent()
  const { extendWorkspaceArchiveRoute } = await import("@meta-uber/mesh-workspace")
  return extendWorkspaceArchiveRoute(current.historyLineage ?? [], current.mirror?.archiveRoute, baseline)
}

async function publishCoveredArchive(workspaceId: string, profile: LocalProfile, baselineId: string,
  publication: HistoryArchivePublication, ensureCurrent: () => void): Promise<void> {
  const ownerPersonId = (await readWorkspaceRevisionRecord(workspaceId))?.projectionOwner
  if (!ownerPersonId) throw new Error("Workspace archive projection is unavailable")
  const authority = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId })
  await publication.ensureCurrent(); ensureCurrent()
  const { openBrowserWorkspaceEngine, workspaceMirrorScope } = await import("./browserWorkspaceEngine")
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: ownerPersonId,
    archiveAuthority: authority.archiveAuthority, mirror: workspaceMirrorScope(publication.config),
    rusty: { access: publication.config, fetch: publication.fetch }, assertActive: ensureCurrent, notify: () => {},
    connect: async () => { throw new Error("Archive publication does not open peer routes") }, handshake: () => undefined })
  if (!runtime) throw new Error("Workspace archive engine is unavailable")
  const published = await runtime.syncMirror(true)
  await publication.ensureCurrent(); ensureCurrent()
  if (!published.complete || published.archive?.baselineId !== baselineId) {
    throw new Error("Workspace archive publication is not confirmed")
  }
}

async function resumeArchive(input: Parameters<typeof compactWorkspaceHistory>[0], checkpoint: WorkspaceEngineCheckpoint, previous?: WorkspaceHistoryBaseline) {
  if (!previous) return
  const { workspaceId, profile, transitionId, publication, ensureCurrent } = input
  const { fromBase64Url } = await import("../domain/identity")
  const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(previous.signed))) as {
    payload?: { transitionId?: unknown; baselineId?: unknown }
  }
  if (parsed.payload?.transitionId !== transitionId) return
  await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "verifyHistoryLineage", baselines: [previous] })
  if (typeof parsed.payload.baselineId !== "string") throw new Error("Workspace archive baseline is invalid")
  ensureCurrent()
  if (publication) await publishCoveredArchive(workspaceId, profile, parsed.payload.baselineId, publication, ensureCurrent)
  return { baselineId: parsed.payload.baselineId }
}

async function archiveAuthority(first: StoredWorkspaceRevision, profile: LocalProfile) {
  const ownerPersonId = first.projectionOwner, heads = first.editorHeads
  if (!ownerPersonId || !heads) throw new Error("Workspace document is unavailable for archiving")
  const binding = await localWorkspaceAdmissionAuthority({ id: first.workspaceId, ownerPersonId })
  if (binding.fingerprint !== first.workspaceEngine?.authorityFingerprint || binding.authority.currentOwner.personId !== profile.identity.personId ||
      !binding.archiveAuthority) throw new Error("Current owner authority is required for history archiving")
  return { ownerPersonId, heads, binding }
}

async function prepareArchive(input: Parameters<typeof compactWorkspaceHistory>[0], checkpoint: WorkspaceEngineCheckpoint,
  request: { previousBaselineId: string | null }) {
  const { workspaceId, transitionId, profile, publication, ensureCurrent } = input
  const personId = profile.identity.personId
  const { runHistoryArchiveInWorker } = await import("./workspaceArchiveWorkerClient")
  const prepared = await runHistoryArchiveInWorker({ kind: "prepare", retainFor: publication ? undefined : personId,
    configuration: checkpoint.configuration, checkpoint: checkpoint.bytes, request: JSON.stringify(request) }, ensureCurrent)
  if (prepared.proposal.workspaceId !== workspaceId || !prepared.proposal.baselineId) throw new Error("Workspace archive proposal changed")
  if (!publication) return { result: prepared }
  if (!prepared.objects?.length) throw new Error("Workspace archive capture is unavailable")
  const result = await (await import("./workspaceHistoryPublication")).coverWorkspaceHistory({
    workspaceId, personId, transitionId, previousBaselineId: request.previousBaselineId,
    configuration: checkpoint.configuration, checkpoint: checkpoint.bytes, request,
    proposal: prepared.proposal as Parameters<typeof coverWorkspaceHistory>[0]["proposal"],
    objects: prepared.objects, publication, ensureCurrent })
  return { result, objects: new Map(prepared.objects.map(object => [object.id, object.bytes])) }
}
