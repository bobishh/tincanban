import { createChatStores } from "./chat/storeSchema"
import { requestResult, transactionDone,
  type StoredWorkspaceRevision, type StoredWorkspaceSnapshot, type WorkspaceAdmissionIndexKey } from "./storageJournalRecords"
import { WORKSPACE_ENGINE_RECOVERY_STORES, WORKSPACE_RECOVERY_STORES, type WorkspaceRecoveryStoreName } from "./workspaceRecoveryStores"
export * from "./storageJournalRecords"

const journalDatabaseName = "tincanban-workspace-state"
const journalStores = [...WORKSPACE_ENGINE_RECOVERY_STORES, "historyProgress"] as const

let journalDatabasePromise: Promise<IDBDatabase> | undefined

function ensureIndexes(store: IDBObjectStore) {
  const index = (name: string, path: string | string[]) => {
    if (!store.indexNames.contains(name)) store.createIndex(name, path)
  }
  index("workspaceId", "workspaceId")
  if (store.name === "revisions") {
    index("engineCatalog", ["workspaceEngine.authorityFingerprint", "workspaceId"])
    index("workspaceRevision", ["workspaceId", "revision"])
    index("editorProjection", ["workspaceId", "workspaceEngine.authorityFingerprint", "editorHeads", "revision"])
    index("workspaceAdmission", ["workspaceId", "projectionOwner", "revision", "admissionKey"])
  } else if (store.name === "snapshots") {
    index("catalog", ["workspaceId", "title", "savedAt"])
    index("archiveDate", ["workspaceId", "archivedAt"])
  }
}

function openCurrentJournal(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(journalDatabaseName, 11)
    let settled = false
    let blockedTimer: ReturnType<typeof setTimeout> | undefined
    request.onupgradeneeded = () => {
      if (settled) { request.transaction?.abort(); return }
      const database = request.result
      for (const name of journalStores) {
        const store = database.objectStoreNames.contains(name)
          ? request.transaction!.objectStore(name) : database.createObjectStore(name, { keyPath: "id" })
        ensureIndexes(store)
      }
      createChatStores(database)
    }
    request.onsuccess = () => {
      if (blockedTimer) clearTimeout(blockedTimer)
      if (settled) { request.result.close(); journalDatabasePromise = undefined; return }
      settled = true
      request.result.onversionchange = () => { request.result.close(); journalDatabasePromise = undefined }
      request.result.onclose = () => { journalDatabasePromise = undefined }
      resolve(request.result)
    }
    request.onerror = () => {
      if (blockedTimer) clearTimeout(blockedTimer)
      if (settled) journalDatabasePromise = undefined
      settled = true
      reject(request.error ?? new Error("IndexedDB open failed"))
    }
    request.onblocked = () => {
      blockedTimer ??= setTimeout(() => {
        settled = true
        const error = new Error("Close other tincanban tabs and reload to finish the storage update. Keep your website data.")
        error.name = "WorkspaceJournalUpgradeBlockedError"
        reject(error)
      }, 1500)
    }
  })
}

export function workspaceRevisionKey(transaction: IDBTransaction, workspaceId: string,
  index: "workspaceRevision"): Promise<[string, string] | undefined>
export function workspaceRevisionKey(transaction: IDBTransaction, workspaceId: string,
  index: "editorProjection"): Promise<[string, string, string[], string] | undefined>
export function workspaceRevisionKey(transaction: IDBTransaction, workspaceId: string,
  index: "workspaceRevision" | "editorProjection") {
  const keys = transaction.objectStore("revisions").index(index)
  return readWorkspaceIndexKey<[string, string] | [string, string, string[], string]>(keys, workspaceId)
}

async function readWorkspaceIndexKey<Key extends IDBValidKey>(index: IDBIndex, workspaceId: string) {
  const cursor = await requestResult(index.openKeyCursor(IDBKeyRange.bound([workspaceId], [workspaceId, []])))
  return cursor?.key as Key | undefined
}

export async function openWorkspaceJournal(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") throw new Error("IndexedDB is not available")
  return journalDatabasePromise ??= openCurrentJournal().catch(error => {
    // A refused upgrade remains queued until its blocking tab closes. Reuse
    // that refusal rather than queueing a retry behind the abandoned request.
    if (!(error instanceof Error && error.name === "WorkspaceJournalUpgradeBlockedError")) journalDatabasePromise = undefined
    throw error
  })
}

export async function readWorkspaceRevisionRecord(workspaceId: string, database?: IDBDatabase) {
  const transaction = (database ?? await openWorkspaceJournal()).transaction("revisions")
  const completion = transactionDone(transaction)
  const row = await requestResult(transaction.objectStore("revisions").get(workspaceId) as IDBRequest<StoredWorkspaceRevision | undefined>)
  await completion
  return row
}

export async function readWorkspaceAdmission(workspaceId: string) {
  const tx = (await openWorkspaceJournal()).transaction("revisions")
  const done = transactionDone(tx)
  const basis = await readWorkspaceIndexKey<[string, string, string, WorkspaceAdmissionIndexKey]>(
    tx.objectStore("revisions").index("workspaceAdmission"), workspaceId)
  const projection = basis && await workspaceRevisionKey(tx, workspaceId, "editorProjection")
  await done
  if (basis && projection?.[3] === basis[2]) {
    const key = basis[3]
    return { ownerPersonId: basis[1], revision: basis[2], heads: projection[2], authorityFingerprint: projection[1],
      admissionKey: Array.isArray(key) ? key[0] : key, reviewEmpty: Array.isArray(key) && key[1] === "empty" }
  }
}

export async function readWorkspaceEngineCheckpoint(workspaceId: string) {
  const revision = await readWorkspaceRevisionRecord(workspaceId)
  if (revision?.recoveryPending) throw new Error("Workspace recovery is pending")
  return revision?.workspaceEngine
}

export async function recordsForWorkspace<T>(
  database: IDBDatabase,
  storeName: WorkspaceRecoveryStoreName,
  workspaceId: string
): Promise<T[]> {
  if (!database.objectStoreNames.contains(storeName)) return []
  const transaction = database.transaction(storeName, "readonly")
  const completion = transactionDone(transaction)
  const records = await requestResult(
    transaction.objectStore(storeName).index("workspaceId").getAll(workspaceId),
  ) as T[]
  await completion
  return records
}

export async function deleteWorkspaceJournal(workspaceId: string): Promise<void> {
  const database = await openWorkspaceJournal()
  const stores = [...WORKSPACE_RECOVERY_STORES, "historyProgress"].filter(name => database.objectStoreNames.contains(name))
  const transaction = database.transaction(stores, "readwrite")
  const completion = transactionDone(transaction)
  for (const name of stores) {
    const store = transaction.objectStore(name)
    const keys = await requestResult(store.index("workspaceId").getAllKeys(workspaceId))
    for (const key of keys) {
      store.delete(key)
    }
  }
  await completion
}

export async function readCommittedWorkspaceProjection(workspaceId: string): Promise<StoredWorkspaceSnapshot | undefined> {
  const database = await openWorkspaceJournal()
  const transaction = database.transaction("snapshots", "readonly")
  const completion = transactionDone(transaction)
  const snapshot = await requestResult(transaction.objectStore("snapshots").get(workspaceId)) as StoredWorkspaceSnapshot | undefined
  await completion
  return snapshot
}

export type CommittedWorkspaceMeta = { id: string; title: string; updatedAt: string; archivedAt?: string | null }

export async function listCommittedWorkspaces(): Promise<CommittedWorkspaceMeta[]> {
  const database = await openWorkspaceJournal()
  const tx = database.transaction(["snapshots", "revisions"])
  const done = transactionDone(tx)
  const snapshots = tx.objectStore("snapshots")
  const ids = await requestResult(tx.objectStore("revisions").index("engineCatalog").getAllKeys()) as string[]
  const rows = await Promise.all(ids.sort().map(id => readWorkspaceCatalogEntry(snapshots, id)))
  await done
  return rows.filter(row => row !== undefined)
}

export async function readWorkspaceCatalogEntry(snapshots: IDBObjectStore, workspaceId: string): Promise<CommittedWorkspaceMeta | undefined> {
  const key = await readWorkspaceIndexKey<[string, string, string]>(snapshots.index("catalog"), workspaceId)
  if (!key) return
  const [id, title, updatedAt] = key
  const archived = await readWorkspaceIndexKey<[string, string]>(snapshots.index("archiveDate"), id)
  return { id, title, updatedAt, archivedAt: archived?.[1] ?? null }
}
