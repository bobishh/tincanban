import { receiveBlindReplicaHistory, type ReceiveContext } from "./blindReplicaHistoryReceive"
import { rememberAdmittedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import { isArchivedStorageSnapshot } from "./archivedSnapshotCoverage"
import type { BlindReplicaStore } from "./blindReplication"

export function createBlindHistoryStoreHooks(context: ReceiveContext): Pick<BlindReplicaStore, "merge" | "receiveHistoryBaseline"> {
  const { config, owner, tincanban, guardIdentity } = context
  return {
    merge: async (id, bytes, authorization) => {
      guardIdentity()
      if (await isArchivedStorageSnapshot(id, owner, bytes, guardIdentity)) return
      await tincanban.mergeAuthorizedWorkspace(id, bytes, authorization)
      await rememberAdmittedRustyWorkspaceAuthority(config, bytes, authorization, guardIdentity)
    },
    receiveHistoryBaseline: async (id, bytes, authorization, history) => {
      await receiveBlindReplicaHistory(context, id, bytes, authorization, history)
      await rememberAdmittedRustyWorkspaceAuthority(config, bytes, authorization, guardIdentity)
    },
  }
}
