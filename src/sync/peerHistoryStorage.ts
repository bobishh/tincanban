import { canonicalizeJson, sha256Base64Url } from "@meta-uber/mesh-identity"
import { prepareArchiveLocators } from "@meta-uber/mesh-replication/history-archive-locator-preparation"
import type { HistoryPreparationIdentity, HistoryPreparationRemote } from "@meta-uber/mesh-replication/history-preparation-journal"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { ArchiveIndexRoot, ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { capturePeerHistoryBackup, preparePeerHistoryBackupBasis, type PeerHistoryBackupEntry } from "../product-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { createWorkspaceHistoryPreparation } from "./historyPreparationRepository"
import { copyPeerHistoryObjects, type PeerHistoryRecoverySource } from "./peerHistoryRecovery"
import { privateReplicaBinding } from "./privateReplicaBinding"
import { workspacePeerHistoryRecoveryLineage } from "./workspacePeerHistoryLineage"
import { createPeerHistoryBackupReader, type DownloadPeerArchiveObject } from "./peerHistoryBackupReader"

const encode = (value: string) => new TextEncoder().encode(value)

/** Reuse the same journal and exact ciphertext after a lost reply or browser restart. */
async function storePeerHistoryArchive(personId: string, source: PeerHistoryRecoverySource & { document: Uint8Array }, config: BlindReplicaConfig,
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
    const baseline = await preparePeerHistoryBackupBasis({ signedJson, document }, payload.archive.context,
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

type HistoryLineage = { personId: string; config: BlindReplicaConfig; activeBaselineId: string;
  trustedScopeAuthority: unknown; ensureCurrent: () => void; guard: () => Promise<void>; download: DownloadPeerArchiveObject }

export async function readWorkspaceHistoryLineage(input: HistoryLineage, removing?: Pick<BlindReplicaConfig, "origin" | "scopeId">) {
  const { personId, config, activeBaselineId, trustedScopeAuthority, ensureCurrent, guard, download } = input
  const { workspaceId } = config
  const previous = createPeerHistoryBackupReader({ personId, workspaceId, activeId: Promise.resolve(activeBaselineId),
    ensureCurrent, guard, download, removing })
  const { sources, missingParents } = await workspacePeerHistoryRecoveryLineage({ personId, workspaceId,
    trustedScopeAuthority, ensureCurrent, guard, activeBaselineId,
    readObject: (_workspaceId, baselineId, objectId, binding) => previous.readObject(baselineId, objectId, binding),
    readSaved: baselineId => previous.readBaseline(baselineId) })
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
  return chain
}

/** Prepare only the active signed chain. */
export async function storeWorkspaceHistoryLineage(input: HistoryLineage & { remote: HistoryPreparationRemote }) {
  const { personId, config, activeBaselineId, ensureCurrent, guard, remote } = input
  const entries: PeerHistoryBackupEntry[] = []
  for (const source of await readWorkspaceHistoryLineage(input)) {
    await guard()
    const { root, baseline } = await storePeerHistoryArchive(personId, source, config, remote, ensureCurrent)
    entries.push({ baselineId: source.baselineId, root, baseline })
  }
  await guard()
  return capturePeerHistoryBackup({ version: 1, keyEpoch: config.keyEpoch, entries }, config.workspaceId, activeBaselineId)
}
