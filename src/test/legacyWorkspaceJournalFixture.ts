import { requestResult } from "../storageJournal"
import { WORKSPACE_RECOVERY_STORES } from "../workspaceRecoveryStores"

export async function createLegacyWorkspaceJournal(): Promise<void> {
  const request = indexedDB.open("tincanban-workspace-state", 7)
  request.onupgradeneeded = () => {
    for (const name of WORKSPACE_RECOVERY_STORES) {
      const store = request.result.createObjectStore(name, { keyPath: "id" })
      store.createIndex("workspaceId", "workspaceId")
      if (name === "deltas") store.createIndex("sequence", ["workspaceId", "generation", "sequence"], { unique: true })
    }
  }
  const database = await requestResult(request)
  database.close()
}
