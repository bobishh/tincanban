import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { openArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import { MAX_ARCHIVE_PART_BYTES, type ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import { createLocatedArchiveStore } from "@meta-uber/mesh-replication/history-archive-locators"
import { decodeBlindBytes, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import type { PeerHistoryBackupEntry } from "../product-replica"
import type { PeerHistoryRecoverySource } from "./peerHistoryRecovery"
import { readPeerHistoryBackupBasis } from "./peerHistoryStorage"
import { openWithReplicaContentKeys } from "./replicaContentKeys"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { getPrivateReplicaProgress, getReplicaConfigurations } from "./privateReplicaRepository"

export type PeerHistoryBackupReader = {
  readObject(baselineId: string, objectId: string, binding: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
  readBaseline(baselineId: string): Promise<(PeerHistoryRecoverySource & { document: Uint8Array }) | undefined>
}

export function createPeerHistoryBackupReader(input: { workspaceId: string; personId: string; activeId: Promise<string | undefined>;
  ensureCurrent: () => void; guard: () => Promise<void>; fetchFor(config: BlindReplicaConfig): RustyFetch;
  destination?: BlindReplicaConfig }): PeerHistoryBackupReader {
  const { workspaceId, personId, activeId, ensureCurrent, guard, fetchFor, destination } = input
  let sources: Promise<ReadRoute[]> | undefined
  async function loadSources() {
    const id = await activeId
    if (!id) return []
    await guard()
    const configs = (destination ? [destination] : await getReplicaConfigurations(personId))
      .filter(config => config.workspaceId === workspaceId && !config.removalPending)
    const available = await Promise.all(configs.map(async config => {
      const archive = await createPeerHistoryBackupRepository(personId, config, ensureCurrent).read(id)
      if (!archive) return []
      const guardStorage = async () => { await guard(); await getPrivateReplicaProgress(personId, config); ensureCurrent() }
      const remote = createArchiveRemote(config, { fetch: fetchFor(config), ensureCurrent: guardStorage })
      return archive.entries.map(entry => createReadRoute(entry, config, archive.keyEpoch, remote.download, guardStorage))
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
function createReadRoute(entry: PeerHistoryBackupEntry, config: BlindReplicaConfig, keyEpoch: number,
  download: ReturnType<typeof createArchiveRemote>["download"], ensureCurrent: () => Promise<void>) {
  const { root } = entry
  let store: Promise<ReturnType<typeof createLocatedArchiveStore>> | undefined
  const open = () => store ??= (async () => {
    const ciphertext = await download(root.root.ciphertextId)
    return openWithReplicaContentKeys(config, keyEpoch, async contentKey => {
      const key = decodeBlindBytes(contentKey)
      const scope = { scopeId: config.scopeId, keyEpoch, key }
      try {
        await openArchiveObject(scope, { ...root.context, objectId: root.root.objectId,
          objectKind: "page", partIndex: 0, partCount: 1 }, root.root.ciphertextId, ciphertext)
        return createLocatedArchiveStore(scope, root, { ensureCurrent,
          download: async id => id === root.root.ciphertextId ? ciphertext : download(id) })
      } finally { key.fill(0) }
    })
  })().catch(error => { store = undefined; throw error })
  return { entry, open }
}
