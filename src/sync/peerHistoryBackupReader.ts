import { MAX_ARCHIVE_PART_BYTES, type ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { BlindReplicaConfig } from "../product-replica/config"
import { openPeerHistoryBackupEntry, readPeerHistoryBackupBasis, type PeerHistoryBackupEntry } from "../product-replica"
import type { PeerHistoryRecoverySource } from "./peerHistoryRecovery"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { withPrivateReplicaOperation } from "./privateReplicaOperation"
import { getPrivateReplicaProgress, getReplicaConfigurations } from "./privateReplicaRepository"

export type PeerHistoryBackupReader = {
  readObject(baselineId: string, objectId: string, binding: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
  readBaseline(baselineId: string): Promise<(PeerHistoryRecoverySource & { document: Uint8Array }) | undefined>
}
export type DownloadPeerArchiveObject = (source: BlindReplicaConfig, id: string) => Promise<EncryptedArchiveObject>

export function createPeerHistoryBackupReader(input: { workspaceId: string; personId: string; activeId: Promise<string | undefined>;
  ensureCurrent: () => void; guard: () => Promise<void>; download: DownloadPeerArchiveObject;
  removing?: Pick<BlindReplicaConfig, "origin" | "scopeId"> }): PeerHistoryBackupReader {
  const { workspaceId, personId, activeId, ensureCurrent, guard, download, removing } = input
  let sources: Promise<ReadRoute[]> | undefined
  async function loadSources() {
    const id = await activeId
    if (!id) return []
    await guard()
    const configs = (await getReplicaConfigurations(personId)).filter(config => config.workspaceId === workspaceId &&
      (removing ? config.scopeId === removing.scopeId && config.origin === removing.origin : !config.removalPending))
    const available = await Promise.all(configs.map(async config => {
      const repository = createPeerHistoryBackupRepository(personId, config, ensureCurrent)
      let archive = await repository.read(id)
      if (!archive && !removing) {
        await withPrivateReplicaOperation(personId, config, async () => undefined)
        await guard()
        archive = await repository.read(id)
      }
      if (!archive) return []
      const guardStorage = async () => { await guard(); await getPrivateReplicaProgress(personId, config); ensureCurrent() }
      return archive.entries.map(entry => createReadRoute(entry, () => openPeerHistoryBackupEntry(entry, config, archive.keyEpoch,
        { download: id => download(config, id), ensureCurrent: guardStorage })))
    }))
    await guard()
    return available.flat()
  }
  const readSources = () => sources ??= loadSources().then(routes => {
    // Board content can arrive before the signed archive route is delivered.
    if (!routes.length) sources = undefined
    return routes
  }).catch(error => { sources = undefined; throw error })

  async function tryRoutes<T>(baselineId: string, read: (route: ReadRoute) => Promise<T | undefined>): Promise<T | undefined> {
    let failure: unknown
    for (const route of await readSources()) {
      if (route.entry.baselineId !== baselineId) continue
      await guard()
      try {
        const result = await read(route)
        await guard()
        if (result !== undefined) return result
      } catch (error) { failure = error }
    }
    await guard()
    if (failure !== undefined) throw failure
  }
  return {
    readObject: (baselineId, objectId, binding) => tryRoutes(baselineId, async route => (await route.open()).read(objectId, MAX_ARCHIVE_PART_BYTES, binding)),
    readBaseline: baselineId => tryRoutes(baselineId, async route => {
      const store = await route.open()
      const { signedJson, document } = await readPeerHistoryBackupBasis(route.entry.baseline, route.entry.root.context, store)
      return { workspaceId, baselineId, signedJson, document,
        read: (objectId, binding) => store.read(objectId, MAX_ARCHIVE_PART_BYTES, binding) }
    }),
  }
}

type ReadRoute = ReturnType<typeof createReadRoute>
function createReadRoute(entry: PeerHistoryBackupEntry, openEntry: () => ReturnType<typeof openPeerHistoryBackupEntry>) {
  let store: ReturnType<typeof openPeerHistoryBackupEntry> | undefined
  const open = () => store ??= openEntry().catch(error => { store = undefined; throw error })
  return { entry, open }
}
