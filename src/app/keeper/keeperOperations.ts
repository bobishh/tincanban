import type { RemovalOptions } from "./deviceSyncKeeper"
import type { MeshPeerView } from "../peer/workspaceConnectionState"

type KeeperRemovalActionOptions = Omit<RemovalOptions, "workspaces"> & {
  workspaces: { id: string; title: string }[]
  peers: () => MeshPeerView[]
  changed: () => void
}
type KeeperSettingsActionOptions = KeeperRemovalActionOptions

export function createKeeperOperations() {
  let removalPersonId = ""
  return {
    traceProjection(peers: MeshPeerView[]) {
      if (!removalPersonId) return
      const personId = removalPersonId
      const projection = peers.filter(peer => peer.personId === personId).map(peer => ({
        personId: peer.personId, workspaceId: peer.workspaceId, deviceId: peer.deviceId, revokedAt: peer.revokedAt,
      }))
      void import("../../diagnostics/keeperRemovalTrace").then(({ recordKeeperRemovalProjection }) => {
        recordKeeperRemovalProjection(projection, "mesh-notify", personId)
      }).catch(() => {})
    },
    async remove(personId: string, options: KeeperRemovalActionOptions): Promise<"removed" | "pending"> {
      removalPersonId = personId
      try {
        const trace = await import("../../diagnostics/keeperRemovalTrace").catch(() => undefined)
        if (trace) return await trace.removeKeeperWithTrace(personId, options)
        const { removeKeeperAccess } = await import("./deviceSyncKeeper")
        const result = await removeKeeperAccess(personId, options)
        options.changed()
        return result
      } finally {
        removalPersonId = ""
      }
    },
    async updateSettings(personId: string, futureBoards: boolean, removeWorkspaceIds: string[], options: KeeperSettingsActionOptions) {
      const { updateKeeperIntegrationAccess } = await import("./deviceSyncKeeper")
      const result = await updateKeeperIntegrationAccess(personId, futureBoards, removeWorkspaceIds, options)
      options.changed()
      return result
    },
  }
}
