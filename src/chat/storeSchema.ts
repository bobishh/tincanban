export const STORE_MESSAGES = "messages"
export const STORE_PROFILES = "profiles"
export const STORE_META = "meta"
export const INDEX_MSG_WORKSPACE_ORDER = "by_workspace_order"
const INDEX_MSG_WORKSPACE = "by_workspace"
export const INDEX_PROF_WORKSPACE = "by_workspace"

/** Chat owns its stores; the workspace database owns their lifetime. */
export function createChatStores(database: IDBDatabase): void {
  if (!database.objectStoreNames.contains(STORE_MESSAGES)) {
    const messages = database.createObjectStore(STORE_MESSAGES, { keyPath: ["workspaceId", "id"] })
    messages.createIndex(INDEX_MSG_WORKSPACE_ORDER, ["workspaceId", "orderKey"], { unique: false })
    messages.createIndex(INDEX_MSG_WORKSPACE, "workspaceId", { unique: false })
  }
  if (!database.objectStoreNames.contains(STORE_PROFILES)) {
    const profiles = database.createObjectStore(STORE_PROFILES, { keyPath: ["workspaceId", "personId"] })
    profiles.createIndex(INDEX_PROF_WORKSPACE, "workspaceId", { unique: false })
  }
  if (!database.objectStoreNames.contains(STORE_META)) database.createObjectStore(STORE_META, { keyPath: "workspaceId" })
}
