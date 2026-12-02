import { canonicalizeJson, sha256Base64Url } from "@meta-uber/mesh-identity"
import { capturePeerHistoryBackup, type PeerHistoryBackup } from "../product-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { openHistoryPreparationRecords } from "./historyPreparationRepository"

/** Local routing metadata carries no access tokens. Availability comes from the matching private connection. */
export function createPeerHistoryBackupRepository(personId: string, config: BlindReplicaConfig, ensureCurrent: () => void) {
  const store = openHistoryPreparationRecords()
  const { workspaceId, origin, scopeId, servicePublicKey } = config
  const scope = sha256Base64Url(new TextEncoder().encode(canonicalizeJson([personId, workspaceId, origin, scopeId, servicePublicKey])))
  const key = async (baselineId: string) => `portable-archive/${await scope}/${baselineId}`
  return {
    async read(baselineId: string): Promise<PeerHistoryBackup | undefined> {
      ensureCurrent()
      const value = await store.get<PeerHistoryBackup>("records", await key(baselineId))
      ensureCurrent()
      return value ? capturePeerHistoryBackup(value, workspaceId, baselineId) : undefined
    },
    async write(baselineId: string, backup: PeerHistoryBackup): Promise<void> {
      const captured = capturePeerHistoryBackup(backup, workspaceId, baselineId)
      const route = await key(baselineId)
      ensureCurrent()
      await store.put("records", route, captured)
      ensureCurrent()
    },
  }
}
