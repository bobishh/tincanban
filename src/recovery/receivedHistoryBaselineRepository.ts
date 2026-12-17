import { readWorkspaceEngineHistoryRows } from "./workspaceEngineHistory"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredReceivedHistoryBaseline,
  type StoredWorkspaceSnapshot, type StoredHistoryProgress, type StoredWorkspaceRevision } from "../storageJournal"

class ReceivedHistoryBaselineRepository {
  constructor(readonly workspaceId: string, readonly ensureCurrent: () => void) {}

  async readActive(): Promise<StoredReceivedHistoryBaseline | undefined> {
    const { workspaceId } = this
    this.ensureCurrent()
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(["snapshots", "receivedBaselines", "historyProgress", "revisions"], "readonly")
    const done = transactionDone(transaction)
    const snapshot = await requestResult(transaction.objectStore("snapshots").get(workspaceId) as IDBRequest<StoredWorkspaceSnapshot | undefined>)
    const progress = snapshot ? undefined
      : await requestResult(transaction.objectStore("historyProgress").get(workspaceId) as IDBRequest<StoredHistoryProgress | undefined>)
    const baselineId = snapshot?.receivedHistory?.baselineId ?? progress?.baselineId
    const row = baselineId ? await requestResult(transaction.objectStore("receivedBaselines")
      .get(`${workspaceId}:baseline:${baselineId}`) as IDBRequest<StoredReceivedHistoryBaseline | undefined>) : undefined
    const retained = activeBaseline(row, workspaceId, baselineId)
    const revision = baselineId && !retained ? await requestResult(transaction.objectStore("revisions")
      .get(workspaceId) as IDBRequest<StoredWorkspaceRevision | undefined>) : undefined
    await done
    const archive = retained ?? (await readWorkspaceEngineHistoryRows(workspaceId, revision?.workspaceEngine, snapshot?.savedAt))
      .find(entry => entry.baselineId === baselineId)
    this.ensureCurrent()
    return archive
  }

  async readArchiveRecords(): Promise<StoredReceivedHistoryBaseline[]> {
    const { workspaceId } = this
    this.ensureCurrent()
    const database = await openWorkspaceJournal()
    const transaction = database.transaction(["receivedBaselines", "snapshots", "revisions"], "readonly")
    const done = transactionDone(transaction)
    const [rows, snapshot, revision] = await Promise.all([
      requestResult(transaction.objectStore("receivedBaselines").index("workspaceId").getAll(workspaceId) as IDBRequest<StoredReceivedHistoryBaseline[]>),
      requestResult(transaction.objectStore("snapshots").get(workspaceId) as IDBRequest<StoredWorkspaceSnapshot | undefined>),
      requestResult(transaction.objectStore("revisions").get(workspaceId) as IDBRequest<StoredWorkspaceRevision | undefined>),
    ])
    await done
    const retained = new Set(rows.map(row => row.id))
    if (snapshot?.receivedHistory) {
      for (const row of await readWorkspaceEngineHistoryRows(workspaceId, revision?.workspaceEngine, snapshot.savedAt)) {
        if (!retained.has(row.id)) rows.push(row)
      }
    }
    this.ensureCurrent()
    // IndexedDB already detaches these records, including the archived snapshot bytes.
    return rows.sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0))
  }
}

function activeBaseline(row: StoredReceivedHistoryBaseline | undefined, workspaceId: string, baselineId: string | null | undefined) {
  return row?.state === "active" && row.workspaceId === workspaceId && row.baselineId === baselineId ? row : undefined
}

export function createReceivedHistoryBaselineRepository(workspaceId: string, ensureCurrent: () => void) {
  if (!workspaceId || workspaceId.length > 256 || typeof ensureCurrent !== "function") throw new Error("Invalid received history repository scope")
  return new ReceivedHistoryBaselineRepository(workspaceId, ensureCurrent)
}
