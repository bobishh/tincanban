import { canonicalizeJson, sha256Base64Url } from "@meta-uber/mesh-identity"
import { prepareArchiveLocators } from "@meta-uber/mesh-replication/history-archive-locator-preparation"
import type { HistoryPreparationIdentity, HistoryPreparationRemote } from "@meta-uber/mesh-replication/history-preparation-journal"
import { decodeBlindBytes, encodeBlindBytes, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import { MAX_ARCHIVE_PART_BYTES, type ArchiveIndexRoot, type ArchiveObjectStore, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { capturePeerHistoryBackup, legacyHistoryReader, parseWireHistoryBaseline, type PeerHistoryBackupBasis, type PeerHistoryBackupEntry } from "../product-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { createWorkspaceHistoryPreparation } from "./historyPreparationRepository"
import { copyPeerHistoryObjects, type PeerHistoryRecoverySource } from "./peerHistoryRecovery"
import { privateReplicaBinding } from "./privateReplicaBinding"
import { workspacePeerHistoryRecoveryLineage } from "./workspacePeerHistoryLineage"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { getPrivateReplicaProgress, getReplicaConfigurations } from "./privateReplicaRepository"

const encode = (value: string) => new TextEncoder().encode(value)
const maxDocumentBytes = 256 * 1024 * 1024
const maxSignedBytes = MAX_ARCHIVE_PART_BYTES

function signedBinding(context: ArchiveTreeContext) {
  return { ...context, indexId: "retained-baseline-signature", objectKind: "part" as const, partIndex: 0, partCount: 1 }
}

function documentBinding(context: ArchiveTreeContext, partIndex: number, partCount: number) {
  return { ...context, indexId: "retained-baseline-document", objectKind: "part" as const, partIndex, partCount }
}

async function prepareBackupBasis(source: { signedJson: Uint8Array; document: Uint8Array }, context: ArchiveTreeContext,
  stage?: (id: string, binding: ReturnType<typeof signedBinding>, bytes: Uint8Array) => Promise<void>): Promise<PeerHistoryBackupBasis> {
  const { signedJson, document } = source
  if (!signedJson.length || signedJson.length > maxSignedBytes || !document.length || document.length > maxDocumentBytes) {
    throw new Error("History backup basis exceeds its bounds")
  }
  const signedId = await sha256Base64Url(signedJson)
  const documentParts: string[] = []
  const partCount = Math.ceil(document.length / MAX_ARCHIVE_PART_BYTES)
  await stage?.(signedId, signedBinding(context), signedJson)
  for (let partIndex = 0; partIndex < partCount; partIndex++) {
    const start = partIndex * MAX_ARCHIVE_PART_BYTES
    const bytes = document.subarray(start, start + MAX_ARCHIVE_PART_BYTES)
    const id = await sha256Base64Url(bytes)
    documentParts.push(id)
    await stage?.(id, documentBinding(context, partIndex, partCount), bytes)
  }
  return { signedId, documentLength: document.length, documentParts }
}

export async function readPeerHistoryBackupBasis(basis: PeerHistoryBackupBasis, context: ArchiveTreeContext, store: ArchiveObjectStore) {
  const signedJson = await store.read(basis.signedId, maxSignedBytes, signedBinding(context))
  if (!signedJson) throw new Error("Stored history signature is incomplete")
  const document = new Uint8Array(basis.documentLength)
  const partCount = basis.documentParts.length
  for (let partIndex = 0; partIndex < partCount; partIndex++) {
    const start = partIndex * MAX_ARCHIVE_PART_BYTES
    const expected = Math.min(MAX_ARCHIVE_PART_BYTES, basis.documentLength - start)
    const bytes = await store.read(basis.documentParts[partIndex]!, expected, documentBinding(context, partIndex, partCount))
    if (!bytes || bytes.length !== expected) throw new Error("Stored history document is incomplete")
    document.set(bytes, start)
  }
  return { signedJson, document }
}

/** Reuse the same journal and exact ciphertext after a lost reply or browser restart. */
export async function storePeerHistoryArchive(personId: string, source: PeerHistoryRecoverySource & { document: Uint8Array }, config: BlindReplicaConfig,
  remote: HistoryPreparationRemote, ensureCurrent: () => void) {
  const signedJson = source.signedJson.slice()
  const { payload } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(signedJson)) as {
    payload: { workspaceId: string; baselineId: string; historyEpoch: number; previousBaselineId: string | null; documentDigest: string;
      archive: { context: ArchiveTreeContext; root: ArchiveIndexRoot; authorityRevision: string } }
  }
  if (payload.workspaceId !== config.workspaceId || payload.workspaceId !== source.workspaceId || payload.baselineId !== source.baselineId) {
    throw new Error("Workspace history backup does not match the storage connection")
  }
  const document = source.document.slice()
  if (await sha256Base64Url(document) !== payload.documentDigest) throw new Error("History backup document differs from its signed basis")
  const { origin, servicePublicKey, scopeId, policyRevision, keyEpoch } = config
  const key = decodeBlindBytes(config.contentKey)
  try {
    const [keyDigest, privateBinding, sourceRevision] = await Promise.all([
      sha256Base64Url(key), sha256Base64Url(encode(privateReplicaBinding(personId, config))), sha256Base64Url(signedJson),
    ])
    const domain = canonicalizeJson([1, personId, sourceRevision, new URL(origin).origin, scopeId, privateBinding])
    const [dataId, directoryId] = await Promise.all([sha256Base64Url(encode(`data/${domain}`)), sha256Base64Url(encode(`directory/${domain}`))])
    const identity: HistoryPreparationIdentity = { transitionId: dataId, personId, workspaceId: source.workspaceId,
      historyEpoch: payload.historyEpoch, sourceRevision, authorityRevision: payload.archive.authorityRevision,
      privateBinding, previousBaselineId: payload.previousBaselineId,
      storage: { origin, servicePublicKey, scopeId, policyRevision, keyEpoch, keyDigest } }
    const data = createWorkspaceHistoryPreparation(identity, ensureCurrent)
    const directory = createWorkspaceHistoryPreparation({ ...identity, transitionId: directoryId }, ensureCurrent)
    const scope = { scopeId, keyEpoch, key }
    const saved = await data.capture([signedJson])
    const baseline = await prepareBackupBasis({ signedJson, document }, payload.archive.context,
      saved.phase === "captured" ? async (id, binding, bytes) => {
        await data.stage(scope, { ...binding, objectId: id }, bytes)
      } : undefined)
    if (saved.phase === "captured") {
      await copyPeerHistoryObjects({ ...source, signedJson }, ensureCurrent, async (id, binding, bytes) => {
        await data.stage(scope, { ...binding, objectId: id }, bytes)
      })
      await data.archive({ ...payload.archive.context, objectId: payload.archive.root.objectId, objectKind: "page", partIndex: 0, partCount: 1 })
    }
    const coverage = await data.cover(remote)
    const located = await prepareArchiveLocators({ data, directory, scope, remote, ensureCurrent })
    if (!coverage.coverage || !located.directory.coverage) throw new Error("Rusty has not confirmed the complete archive and its directory")
    return { root: located.root, baseline, data: coverage.coverage, directory: located.directory.coverage }
  } finally { key.fill(0) }
}

/** Prepare only the active signed chain. Unrelated retained histories never travel in a normal board backup. */
export async function storeWorkspaceHistoryLineage(input: { personId: string; config: BlindReplicaConfig; activeBaselineId: string;
  trustedScopeAuthority: unknown; ensureCurrent: () => void; guard: () => Promise<void>; remote: HistoryPreparationRemote;
  fetchFor: (config: BlindReplicaConfig) => RustyFetch }) {
  const { personId, config, activeBaselineId, trustedScopeAuthority, ensureCurrent, guard, remote, fetchFor } = input
  const { sources, missingParents } = await workspacePeerHistoryRecoveryLineage({ personId, workspaceId: config.workspaceId,
    trustedScopeAuthority, ensureCurrent, guard, activeBaselineId,
    readSaved: createLegacyArchiveSourceReader(personId, config.workspaceId, ensureCurrent, guard, fetchFor) })
  const byId = new Map(sources.map(source => [source.baselineId, source]))
  const chain: typeof sources = []
  let id: string | null = activeBaselineId
  while (id) {
    const source = byId.get(id)
    if (!source || chain.length >= 256 || missingParents.some(missing => missing.baselineId === id)) {
      throw new Error("Original history is incomplete on this device")
    }
    chain.push(source)
    const signed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as {
      payload: { previousBaselineId: string | null }
    }
    id = signed.payload.previousBaselineId
  }
  const entries: PeerHistoryBackupEntry[] = []
  for (const source of chain) {
    await guard()
    const { root, baseline } = await storePeerHistoryArchive(personId, source, config, remote, ensureCurrent)
    entries.push({ baselineId: source.baselineId, root, baseline })
  }
  await guard()
  return capturePeerHistoryBackup({ version: 1, keyEpoch: config.keyEpoch, entries }, config.workspaceId, activeBaselineId)
}

export function createLegacyArchiveSourceReader(personId: string, workspaceId: string, ensureCurrent: () => void,
  guard: () => Promise<void>, fetchFor: (config: BlindReplicaConfig) => RustyFetch) {
  const repository = createReceivedHistoryBaselineRepository(workspaceId, ensureCurrent)
  let rows: ReturnType<typeof repository.readArchiveRecords> | undefined
  return async (baselineId: string): Promise<(PeerHistoryRecoverySource & { document: Uint8Array }) | undefined> => {
    await guard()
    const row = (await (rows ??= repository.readArchiveRecords())).find(value =>
      value.baselineId === baselineId && value.scopeId && value.wire !== undefined)
    if (!row) return
    const configs = await getReplicaConfigurations(personId)
    const old = configs.find(value => value.workspaceId === workspaceId && value.scopeId === row.scopeId &&
      value.servicePublicKey === row.pinnedStorage?.servicePublicKey && !value.removalPending)
    if (!old) return
    const wire = parseWireHistoryBaseline(row.wire)
    if (wire.signedJson !== encodeBlindBytes(row.signedJson)) throw new Error("Saved archive route differs from its original signature")
    const requireAccess = async () => { await guard(); await getPrivateReplicaProgress(personId, old); ensureCurrent() }
    const remote = createArchiveRemote(old, { fetch: fetchFor(old), ensureCurrent: requireAccess })
    const retained = new Map(row.encryptedObjects.map(entry => [entry.ciphertextId, entry.object as EncryptedArchiveObject]))
    const store = await legacyHistoryReader(wire, old).openArchive({ ensureCurrent: requireAccess,
      download: async id => retained.get(id) ?? remote.download(id) })
    return { workspaceId, baselineId, signedJson: row.signedJson, document: row.document,
      read: (id, binding) => store.read(id, MAX_ARCHIVE_PART_BYTES, binding) }
  }
}
