import { checkpointAdmissionReady } from "./historyCheckpointSource"
import type { useTincanban } from "../state"
import { discoverBlindKeeper } from "./blindClient"
import type { BlindReplicaConfig, BlindReplicaStore } from "./blindReplication"
import { readReplicaWriterUpgrade } from "./privateReplicaRepository"

export function checkpointHooks(tincanban: ReturnType<typeof useTincanban>, config: BlindReplicaConfig, ensureIdentity: () => void): Pick<BlindReplicaStore, "checkpointAllowed" | "prepareCheckpoint"> {
  async function ready(bytes?: Uint8Array): Promise<boolean> {
    // History verification can fail independently of ordinary replica delivery.
    const allowed = await checkpointAdmissionReady(tincanban, config.workspaceId, bytes).catch(() => false)
    ensureIdentity()
    return allowed
  }
  return {
    checkpointAllowed: async request => {
      ensureIdentity()
      const profile = tincanban.getCurrentProfile()
      if (request && (request.identity.personId !== profile?.identity.personId || request.deviceId !== profile.device.deviceId)) return false
      if (!profile || await readReplicaWriterUpgrade(profile.identity.personId, config)) return false
      ensureIdentity()
      return ready()
    },
    prepareCheckpoint: async (bytes, object, expectedSequence) => {
      ensureIdentity()
      if (!await ready(bytes)) return undefined
      const service = await discoverBlindKeeper(config.origin)
      if (service.servicePublicKey !== config.servicePublicKey) throw new Error("Rusty service identity changed")
      if (service.snapshotCheckpoints !== 1) return undefined
      const profile = tincanban.getCurrentProfile()
      if (!profile) throw new Error("Identity unavailable")
      const request = await (await import("./blindCheckpoint")).prepareBlindCheckpoint(config, object, expectedSequence, profile)
      ensureIdentity()
      return request
    },
  }
}
