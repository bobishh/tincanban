import { free, getHeads, getMissingDeps, hasHeads, load } from "@automerge/automerge/slim"
import { readArchiveIndex, type ArchiveObjectStore, type ArchiveIndexRoot, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { sha256Base64Url } from "../domain/identity"
import { defaultStorage } from "../storage"
import { readPeerHistoryRecoveryObject } from "./workspacePeerHistoryRecoveryObjects"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { createLegacyArchiveSourceReader } from "./peerHistoryStorage"

export type HistoryCatalogue = { context: ArchiveTreeContext; root: ArchiveIndexRoot }
type LegacyArchiveReader = ReturnType<typeof createLegacyArchiveSourceReader>
export type OpenLegacyArchiveReader = () => Promise<LegacyArchiveReader>
type Checkpoint = { workspaceId: string; baselineId: string; genesisHash: string; admittedHeads: string[]; archive: HistoryCatalogue;
  previousBaselineId: string | null; scopeAuthority?: { genesis: unknown } }

async function findArchivedChange(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]) {
  const key = `change/${hash}`
  const { entries } = await readArchiveIndex(catalogue.context, catalogue.root, {
    read, async write() { throw new Error("Archive proofs are read only") },
  }, { prefix: key, limit: 1 })
  return entries.find(entry => entry.key === key)
}

/** Peers prove the local original remains present in the archive when adopting a baseline. */
export async function archiveContainsHead(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  return Boolean(await findArchivedChange(catalogue, hash, read))
}

/** Advancing a storage cursor without admission requires the original admitted decision. */
export async function archiveContainsAdmittedChange(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  const entry = await findArchivedChange(catalogue, hash, read)
  if (!entry) return false
  const limit = 256 * 1024
  const bytes = await read(entry.objectId, limit, { ...catalogue.context, objectKind: "record", partIndex: 0, partCount: 1 })
  if (!bytes || bytes.length > limit || await sha256Base64Url(bytes) !== entry.objectId) return false
  const change = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
    kind: string; version: number; hash: string; workspaceId: string; historyEpoch: number; observation?: { type: string }
  }
  return change.kind === "workspace-history-archive-record" && change.version === 1 && change.hash === hash &&
    change.workspaceId === catalogue.context.workspaceId && change.historyEpoch === catalogue.context.historyEpoch &&
    change.observation?.type === "admitted"
}

/** A storage cursor can still contain snapshots of changes already in the current local archive. */
export async function isArchivedStorageSnapshot(workspaceId: string, personId: string, bytes: Uint8Array, guard: () => void,
  openLegacyReader?: OpenLegacyArchiveReader): Promise<boolean> {
  return withLocalArchive(workspaceId, personId, guard, async (basis, checkpoint) => {
    const heads = archivedHeads(bytes, checkpoint)
    if (!heads) return false
    if (!await archiveCoversHashes(basis, checkpoint, heads, personId, guard, openLegacyReader)) {
      throw new Error("Storage contains an edit outside this board's archived history")
    }
    return true
  })
}

/** Old transport deltas can advance the cursor only when every supplied change and head is retained. */
export function isArchivedStorageDelta(workspaceId: string, personId: string, hashes: readonly string[], guard: () => void,
  openLegacyReader?: OpenLegacyArchiveReader): Promise<boolean> {
  return withLocalArchive(workspaceId, personId, guard,
    (basis, checkpoint) => archiveCoversHashes(basis, checkpoint, hashes, personId, guard, openLegacyReader))
}

async function withLocalArchive(workspaceId: string, personId: string, guard: () => void,
  check: (basis: WasmVerifiedReceivedHistoryBaseline, checkpoint: Checkpoint) => Promise<boolean>) {
  if (!await defaultStorage.readWorkspaceBaselineId(workspaceId)) return false
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(workspaceId, guard)
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const basis = cached ?? await reverifyActiveHistoryForWorkspace(workspaceId, personId, guard)
  if (!basis) throw new Error("Local board checkpoint changed during storage sync")
  try {
    const { payload } = basis.envelope() as { payload: Checkpoint }
    if (payload.workspaceId !== workspaceId) throw new Error("Local checkpoint belongs to another workspace")
    const covered = await check(basis, payload)
    guard()
    if (await defaultStorage.readWorkspaceBaselineId(workspaceId) !== payload.baselineId) {
      throw new Error("Local board checkpoint changed during storage sync")
    }
    guard()
    return covered
  } finally { if (!cached) basis.free() }
}

function archivedHeads(bytes: Uint8Array, payload: Checkpoint): string[] | undefined {
  const snapshot = load(bytes)
  try {
    if (hasHeads(snapshot, [payload.genesisHash])) return undefined
    const heads = getHeads(snapshot)
    if (!heads.length || heads.length > 256 || getMissingDeps(snapshot, heads).length) {
      throw new Error("Storage snapshot does not contain a complete archived frontier")
    }
    return heads
  } finally { free(snapshot) }
}

async function archiveCoversHashes(basis: WasmVerifiedReceivedHistoryBaseline, checkpoint: Checkpoint, hashes: readonly string[],
  personId: string, guard: () => void, openLegacyReader?: OpenLegacyArchiveReader) {
  const missing = new Set(hashes)
  const retained = basis.plaintextObjects() as Map<string, Uint8Array>
  let reader: ReturnType<OpenLegacyArchiveReader> | undefined
  const readSaved = openLegacyReader && (async (id: string) => (await (reader ??= openLegacyReader()))(id))
  let legacy: ReturnType<LegacyArchiveReader> | undefined
  await checkCatalogue(checkpoint, missing, async (id, _limit, binding) => {
    const local = retained.get(id) ?? await readPeerHistoryRecoveryObject(personId, checkpoint.workspaceId, checkpoint.baselineId, id, guard)
    if (local || !binding || !readSaved) return local
    return (await (legacy ??= readSaved(checkpoint.baselineId)))?.read(id, binding)
  }, guard)
  if (!missing.size || !checkpoint.previousBaselineId || !checkpoint.scopeAuthority) return !missing.size
  const { workspacePeerHistoryRecoveryLineage } = await import("./workspacePeerHistoryLineage")
  const trustedScopeAuthority = { genesis: checkpoint.scopeAuthority.genesis, grants: [], grantIssuers: [], revocations: [],
    controlTransfers: [], successionTransfers: [] }
  const lineage = await workspacePeerHistoryRecoveryLineage({ workspaceId: checkpoint.workspaceId, personId,
    trustedScopeAuthority, ensureCurrent: guard, guard, activeBaselineId: checkpoint.baselineId, readSaved })
  const sources = new Map(lineage.sources.map(source => [source.baselineId, source]))
  let parentId = checkpoint.previousBaselineId
  for (let depth = 1; parentId && missing.size && depth < 256; depth++) {
    const source = sources.get(parentId)
    if (!source) return false
    const { payload } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as { payload: Checkpoint }
    await checkCatalogue(payload, missing, async (id, _limit, binding) => binding && source.read(id, binding), guard)
    parentId = payload.previousBaselineId ?? ""
  }
  return !missing.size
}

async function checkCatalogue(checkpoint: Checkpoint, missing: Set<string>, read: ArchiveObjectStore["read"], guard: () => void) {
  const admittedHeads = new Set(checkpoint.admittedHeads)
  for (const hash of missing) {
    guard()
    if (admittedHeads.has(hash) || await archiveContainsAdmittedChange(checkpoint.archive, hash, read)) missing.delete(hash)
  }
}
