import { canonicalizeJson, fromBase64Url } from "../../domain/identity"
import { contentKeysForEpoch } from "../../domain/replicaContentKeys"
import type { BlindReplicaConfig } from "../../product-replica/config"
import type { useTincanban } from "../../state"
import { readWorkspaceAdmission } from "../../storageJournal"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import type { HistoryRecoveryArchiveSource, HistoryRecoveryRecord } from "../../recovery/historyRecoveryArchive"
import { runHistoryRecoveryExportInWorker } from "../../runtime/workspaceArchiveWorkerClient"
import { listRetainedWorkspaceRecoveryArchives, retainWorkspaceRecoveryArchives } from "../../recovery/workspaceHistoryRecoveryArchives"
import { listWorkspaceRecoveryObjectIndex, readWorkspaceRecoveryObject, retainWorkspaceRecoveryObjects } from "../../recovery/workspaceHistoryRecoveryObjects"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { originalArchiveRoute } from "@meta-uber/mesh-workspace"
import { peerStore } from "../peer/peerStore"
import { assertParticipantStorageAccess } from "./workspaceRustyAccess"
import { createRustyAuthorityPass, createRustyIdentityProfileScopeFetcher } from "./rustyIdentityTransport"

type App = ReturnType<typeof useTincanban>
type Input = { app: App; config: BlindReplicaConfig; ensureCurrent: () => void }

async function confirmCheckpoint(config: BlindReplicaConfig, revisionId: string, fingerprint: string) {
  const revision = await readWorkspaceAdmission(config.workspaceId)
  if (!revision || revision.revision !== revisionId ||
      revision.authorityFingerprint !== fingerprint) {
    throw new Error("Workspace checkpoint changed during archive retention")
  }
  return { checkpointRevision: revision.revision, authorityFingerprint: revision.authorityFingerprint }
}

async function open(input: Input) {
  const { app, config, ensureCurrent } = input
  ensureCurrent()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during archive retention")
  const first = await readWorkspaceAdmission(config.workspaceId)
  if (!first?.ownerPersonId) throw new Error("Workspace checkpoint unavailable during archive retention")
  const owner = first.ownerPersonId
  ensureCurrent()
  const runtime = await openBrowserWorkspaceEngine({ workspace: config.workspaceId, profile, genesisOwner: owner,
    assertActive: ensureCurrent, notify: () => {}, handshake: () => undefined,
    connect: async () => { throw new Error("Archive retention does not use peer transport") } })
  if (!runtime) throw new Error("Workspace checkpoint unavailable during archive retention")
  const lineage = await runtime.historyLineage()
  if (lineage.length) await runtime.verifyHistoryLineage(lineage)
  const activeArchive = await runtime.activeArchive()
  if (lineage.length && !activeArchive) throw new Error("Archive locator is unavailable")
  const checkpoint = await confirmCheckpoint(config, first.revision, first.authorityFingerprint)
  ensureCurrent()
  return { profile, runtime, capture: { ...checkpoint, activeArchive: activeArchive ?? null, lineage } }
}

export async function captureArchiveForReplicaRemoval(input: Input) {
  return (await open(input)).capture
}

type Capture = Awaited<ReturnType<typeof captureArchiveForReplicaRemoval>>
type RetainInput = { app: App; config: BlindReplicaConfig; capture: Capture; recoveryId: string;
  ensureCurrent: () => Promise<void>; guard: () => void }

function sourceFor(config: BlindReplicaConfig, capture: Capture): HistoryRecoveryArchiveSource[] {
  const active = capture.activeArchive
  if (!active) return []
  return capture.lineage.map((baseline, index) => {
    const signedJson = fromBase64Url(baseline.signed)
    const route = active.copies?.[index] ?? originalArchiveRoute(baseline)
    if (!route || route.scopeId !== config.scopeId) throw new Error("Earlier archive locator or scope is unavailable")
    const { scopeId, keyEpoch } = route
    const keys = contentKeysForEpoch(config, keyEpoch)
    if (keys.length !== 1) throw new Error("Archive reading key is ambiguous or unavailable")
    return { id: route.baselineId, workspaceId: config.workspaceId,
      scope: { scopeId, keyEpoch, key: decodeBlindBytes(keys[0]!) }, roots: [route.locator], signedJson,
      authorityEvidence: { lineage: capture.lineage } }
  })
}

export async function retainArchiveBeforeReplicaRemoval(input: RetainInput): Promise<void> {
  const { app, config, capture, recoveryId, ensureCurrent, guard } = input
  await ensureCurrent()
  const opened = await open({ app, config, ensureCurrent: guard })
  if (canonicalizeJson(opened.capture) !== canonicalizeJson(capture)) throw new Error("Workspace archive checkpoint changed")
  const sources = sourceFor(config, capture), records: HistoryRecoveryRecord[] = []
  const profile = opened.profile, pass = createRustyAuthorityPass()
  const current = async () => {
    await ensureCurrent()
    await confirmCheckpoint(config, capture.checkpointRevision, capture.authorityFingerprint)
    await assertParticipantStorageAccess(profile, config)
    guard()
  }
  const fetch = createRustyIdentityProfileScopeFetcher({ profile, access: config, ensureCurrent: current, authorityPass: pass,
    workspace: { workspaceId: config.workspaceId, authorityIsReadOnly: () => true, scopeAuthority: async () => {
      const authority = await peerStore.getWorkspaceAuthority(config.workspaceId)
      if (!authority?.scopeAuthoritySnapshot) throw new Error("Verified workspace scope authority is unavailable")
      return authority.scopeAuthoritySnapshot
    } } })
  // The signed fetcher checks credentials and revision at the network boundary.
  // Local traversal only stages records in memory until the next durable check.
  const remote = createArchiveRemote(config, { fetch, ensureCurrent: guard })
  const { manifest } = await pass.run(() => runHistoryRecoveryExportInWorker({ workspaceId: config.workspaceId, sources,
    ensureCurrent: guard, write: async record => { records.push(record) }, download: (_source, id) => remote.download(id),
  }))
  if (manifest.coverage !== "complete") throw new Error("Workspace archive retention is incomplete")
  await current()
  await retainWorkspaceRecoveryArchives(profile.identity.personId, config.workspaceId, recoveryId, records, guard)
  await current()
  await retainWorkspaceRecoveryObjects(profile.identity.personId, config.workspaceId, recoveryId, records, guard)
  await current()
  await verifyRetainedArchiveBeforeReplicaRemoval({ app, config, capture, recoveryId, guard })
  await current()
}

export async function verifyRetainedArchiveBeforeReplicaRemoval(input: Omit<RetainInput, "ensureCurrent">): Promise<void> {
  const { app, config, capture, recoveryId, guard } = input
  guard()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during archive verification")
  const person = profile.identity.personId, sources = sourceFor(config, capture)
  if (!sources.length) return
  const retained = await listRetainedWorkspaceRecoveryArchives(person, config.workspaceId, guard)
  const records: HistoryRecoveryRecord[] = []
  const { manifest } = await runHistoryRecoveryExportInWorker({ workspaceId: config.workspaceId, sources, ensureCurrent: guard,
    write: async record => { records.push(record) }, download: (_source, id) => readWorkspaceRecoveryObject(person, config.scopeId, id, guard) })
  if (manifest.coverage !== "complete") throw new Error("Retained workspace archive is incomplete")
  const expected = records.filter(record => record.kind === "archive-source")
  if (expected.some(source => !retained.some(value => canonicalizeJson(value.source) === canonicalizeJson(source)))) {
    throw new Error("Retained workspace archive source is unavailable")
  }
  const index = await listWorkspaceRecoveryObjectIndex(person, config.workspaceId, recoveryId, guard)
  const objects = records.filter(record => record.kind === "encrypted-object").map(record => `${record.scopeId}/${record.ciphertextId}`).sort()
  if (!index || canonicalizeJson(index.objects.map(record => `${record.scopeId}/${record.ciphertextId}`).sort()) !== canonicalizeJson(objects)) {
    throw new Error("Retained workspace archive index is incomplete")
  }
  guard()
}
