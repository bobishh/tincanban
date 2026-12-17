import { canonicalizeJson, sha256Base64Url } from "../domain/identity"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import type { BlindReplicaConfig } from "../product-replica/config"
import { createArchiveRemote, type ArchiveRemoteAccess } from "@meta-uber/mesh-replication/history-archive-remote"
import { prepareArchiveLocators } from "@meta-uber/mesh-replication/history-archive-locator-preparation"
import type { ArchiveEncryptionBinding } from "@meta-uber/mesh-replication/history-archive-crypto"
import { createWorkspaceHistoryPreparation } from "../recovery/historyPreparationRepository"
import { privateReplicaConfigurationKey } from "../app/rusty/privateReplicaBinding"

export type HistoryArchivePublication = { config: BlindReplicaConfig;
  fetch(input: string, init: RequestInit): Promise<Response>; ensureCurrent(): Promise<void> }
export type CapturedArchiveObject = { id: string; bytes: Uint8Array; binding: Omit<ArchiveEncryptionBinding, "objectId"> }
type Proposal = { kind: string; workspaceId: string; baselineId: string; historyEpoch: number; authorityRevision: string;
  archive: { context: { workspaceId: string; historyEpoch: number; indexId: string }; root: { objectId: string }; captureRevision: string } }

/** Upload exact Native capture, verify storage coverage and let WorkspaceEngine bind the signed locator. */
export async function coverWorkspaceHistory(input: { workspaceId: string; personId: string; transitionId: string;
  previousBaselineId: string | null; configuration: string; checkpoint: string; request: unknown; proposal: Proposal;
  objects: CapturedArchiveObject[]; publication: HistoryArchivePublication; ensureCurrent(): void }) {
  const { workspaceId, personId, transitionId, proposal, publication, ensureCurrent } = input
  const { config } = publication
  const { data, directory, scope, directoryId, cover } = await preparePublication(workspaceId, personId, transitionId,
    proposal.historyEpoch, proposal.archive.captureRevision, proposal.authorityRevision, input.previousBaselineId, publication, ensureCurrent)
  const { key } = scope
  const source = new TextEncoder().encode(canonicalizeJson({ configuration: input.configuration, checkpoint: input.checkpoint, request: input.request }))
  function* chunks() { for (let offset = 0; offset < source.length; offset += 128 * 1024) yield source.subarray(offset, offset + 128 * 1024) }
  await publication.ensureCurrent(); ensureCurrent()
  await data.capture(chunks())
  for (const object of input.objects) {
    ensureCurrent()
    await data.stage(scope, { ...object.binding, objectId: object.id }, object.bytes)
  }
  const root = { ...proposal.archive.context, objectId: proposal.archive.root.objectId,
    objectKind: "page" as const, partIndex: 0, partCount: 1 }
  await data.archive(root)
  const { covered, located } = await cover()
  const encrypted = new Map<string, string>()
  for (const journal of [data, directory]) for await (const object of journal.objects()) {
    const encoded = canonicalizeJson(object.sealed.object), previous = encrypted.get(object.sealed.ciphertextId)
    if (previous !== undefined && previous !== encoded) throw new Error("Archive ciphertext changed")
    encrypted.set(object.sealed.ciphertextId, encoded)
  }
  await publication.ensureCurrent(); ensureCurrent()
  const coverage = { scope: { scopeId: scope.scopeId, keyEpoch: scope.keyEpoch, key: Array.from(key) }, locator: located.root,
    authority: { scopeId: config.scopeId, policyRevision: config.policyRevision, servicePublicKey: config.servicePublicKey },
    dataTransitionId: transitionId, directoryTransitionId: directoryId, dataReceipt: covered.coverage, directoryReceipt: located.directory.coverage }
  const { runHistoryArchiveInWorker } = await import("./workspaceArchiveWorkerClient")
  const result = await runHistoryArchiveInWorker({ kind: "covered", configuration: input.configuration, checkpoint: input.checkpoint,
    request: JSON.stringify(input.request), coverage: JSON.stringify(coverage), objects: encrypted }, ensureCurrent) as { proposal: Proposal; document: string }
  await publication.ensureCurrent(); ensureCurrent()
  return { ...result, locator: located.root, scopeId: scope.scopeId, keyEpoch: scope.keyEpoch }
}

async function preparePublication(workspaceId: string, personId: string, transitionId: string, historyEpoch: number,
  sourceRevision: string, authorityRevision: string, previousBaselineId: string | null, publication: HistoryArchivePublication, ensureCurrent: () => void) {
  const { config } = publication
  const key = decodeBlindBytes(config.contentKey)
  if (key.length !== 32) throw new Error("Archive storage key is invalid")
  const scope = { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key }
  const encoder = new TextEncoder(), digest = async (value: unknown) => sha256Base64Url(encoder.encode(canonicalizeJson(value)))
  const identity = { transitionId, personId, workspaceId, historyEpoch,
    sourceRevision, authorityRevision,
    privateBinding: await digest({ personId, workspaceId, binding: privateReplicaConfigurationKey(config) }),
    previousBaselineId, storage: { origin: config.origin, scopeId: config.scopeId,
      policyRevision: config.policyRevision, servicePublicKey: config.servicePublicKey,
      keyEpoch: scope.keyEpoch, keyDigest: await sha256Base64Url(key) } }
  const data = createWorkspaceHistoryPreparation(identity, ensureCurrent)
  const directoryId = await digest(["workspace-history-directory", transitionId])
  const directory = createWorkspaceHistoryPreparation({ ...identity, transitionId: directoryId }, ensureCurrent)
  async function cover() {
    const access: ArchiveRemoteAccess = { origin: config.origin, scopeId: config.scopeId, policyRevision: config.policyRevision,
      servicePublicKey: config.servicePublicKey, readToken: config.readToken, writeToken: config.writeToken }
    const remote = createArchiveRemote(access, { fetch: publication.fetch, ensureCurrent: publication.ensureCurrent })
    const covered = await data.cover(remote)
    const located = await prepareArchiveLocators({ data, directory, scope, remote, ensureCurrent: publication.ensureCurrent })
    if (!covered.coverage || !located.directory.coverage) throw new Error("Archive storage coverage is unavailable")
    return { covered, located }
  }
  return { data, directory, scope, directoryId, cover }
}

export async function publishRetainedHistory(runtime: NonNullable<Awaited<ReturnType<typeof openBrowserWorkspaceEngine>>>,
  personId: string, publication: HistoryArchivePublication, guard: () => void) {
  const { config, ensureCurrent } = publication
  const { workspaceId, scopeId, keyEpoch } = config
  const { listRetainedWorkspaceRecoveryArchives } = await import("../recovery/workspaceHistoryRecoveryArchives")
  const retained = await listRetainedWorkspaceRecoveryArchives(personId, workspaceId, guard)
  if (!retained.length) return false
  const { copyWorkspaceArchive, createLocatedWorkspaceArchiveReader, originalArchiveRoute } = await import("@meta-uber/mesh-workspace")
  const { readWorkspaceRecoveryObject } = await import("../recovery/workspaceHistoryRecoveryObjects")
  const lineage = await runtime.historyLineage()
  await runtime.verifyHistoryLineage(lineage)
  const routes = []
  for (const baseline of lineage) {
    const original = originalArchiveRoute(baseline)
    const source = retained.find(entry => entry.source.signedJson === baseline.signed)?.source
    if (!original || !source || source.id !== original.baselineId) throw new Error("Missing retained archive generation")
    const { baselineId } = original
    const read = createLocatedWorkspaceArchiveReader({ baseline, locator: source.roots[0]!,
      scope: { scopeId: source.scopeId, keyEpoch: source.keyEpoch, key: decodeBlindBytes(source.key) }, ensureCurrent: guard,
      download: async id => {
        const object = await readWorkspaceRecoveryObject(personId, source.scopeId, id, guard)
        if (!object) throw new Error("Missing retained archive object")
        return object
      } })
    const digest = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(["copy", personId, baselineId, privateReplicaConfigurationKey(config)])))
    const { data, scope, cover } = await preparePublication(workspaceId, personId, digest, original.locator.context.historyEpoch,
      baselineId, digest, null, publication, guard)
    await ensureCurrent()
    const state = await data.capture([decodeBlindBytes(baseline.signed)])
    if (state.phase === "captured") {
      const root = await copyWorkspaceArchive(baseline, read, async (binding, bytes) => { await data.stage(scope, binding, bytes) })
      await data.archive(root)
    }
    if ((await data.read())?.objectCount !== original.locator.root.count) throw new Error("Incomplete archive copy")
    const { located } = await cover()
    routes.push({ baselineId, scopeId, keyEpoch, locator: located.root })
  }
  await ensureCurrent()
  await runtime.dispatch({ type: "mirrorSnapshot", baseline: routes.at(-1)!.baselineId, route: canonicalizeJson(routes) }, { project: false })
  return true
}
