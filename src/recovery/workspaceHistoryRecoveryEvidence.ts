import { canonicalizeJson, sha256Base64Url, toBase64Url } from "../domain/identity"
import { openWorkspaceJournal, readWorkspaceRevisionRecord, transactionDone, type StoredWorkspaceRevision, type StoredWorkspaceSnapshot } from "../storageJournal"
import { defaultStorage } from "../storage"
import type { HistoryRecoveryEvidencePart } from "./historyRecoveryArchive"
import { WORKSPACE_ENGINE_RECOVERY_STORES, WORKSPACE_RECOVERY_STORES, type WorkspaceRecoveryStoreName } from "../workspaceRecoveryStores"
import { readStoredWorkspaceRecoveryImport, retainWorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryJournal"
import { readWorkspaceEngineHistoryRows } from "./workspaceEngineHistory"
import { meshTrace } from "../diagnostics/meshTrace"
import initPolicy, { workspace_recovery_evidence_digest } from "../vendor/browser-policy/tincanban_browser_policy.js"

const STORES = WORKSPACE_RECOVERY_STORES
const engineStores = new Set<WorkspaceRecoveryStoreName>(WORKSPACE_ENGINE_RECOVERY_STORES)
const PART_BYTES = 256 * 1024
const MAX_SOURCE_BYTES = 512 * 1024 * 1024
const encoder = new TextEncoder()

async function detachEvidenceValue(value: unknown, rowId: string, binaries: Array<{ id: string; bytes: Uint8Array; path: string[] }>,
  nodes: { count: number }, path: string[] = [], depth = 0): Promise<unknown> {
  if (++nodes.count > 1_048_576 || depth > 64) throw new Error("Recovery evidence structure exceeds size limit")
  if (isPrimitive(value)) return value
  if (value instanceof Uint8Array) {
    const id = await sha256Base64Url(encoder.encode(canonicalizeJson([rowId, path])))
    binaries.push({ id, bytes: value, path })
    return null
  }
  if (Array.isArray(value)) return detachEvidenceArray(value, rowId, binaries, nodes, path, depth)
  if (!isPlainRecord(value)) throw new Error("Unsupported local recovery evidence value")
  const entries: Array<[string, unknown]> = []
  for (const [key, child] of Object.entries(value)) if (child !== undefined) {
    entries.push([key, await detachEvidenceValue(child, rowId, binaries, nodes, [...path, key], depth + 1)])
  }
  return Object.fromEntries(entries)
}

/** Preserve current evidence before publishing a replacement checkpoint. */
export async function retainCurrentWorkspaceRecovery(personId: string, workspaceId: string, recoveryId: string,
  ensureCurrent: () => void): Promise<void> {
  const { decodeWorkspaceRecoveryEvidence } = await import("./workspaceHistoryRecoveryDecode")
  const source = await createWorkspaceHistoryRecoveryEvidence(workspaceId, ensureCurrent, personId)
  const records = []
  for await (const part of source.evidence) records.push(part)
  const decoded = await decodeWorkspaceRecoveryEvidence(records, workspaceId)
  await source.assertUnchanged()
  await retainWorkspaceRecoveryJournal(personId, workspaceId, recoveryId, "copy", decoded.journal, ensureCurrent)
  await source.assertUnchanged()
}
function isPrimitive(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
async function detachEvidenceArray(value: unknown[], rowId: string, binaries: Array<{ id: string; bytes: Uint8Array; path: string[] }>,
  nodes: { count: number }, path: string[], depth: number): Promise<unknown[]> {
  const result: unknown[] = []
  for (const [index, child] of value.entries()) result.push(await detachEvidenceValue(child, rowId, binaries, nodes, [...path, String(index)], depth + 1))
  return result
}

/** Explicit backup only: preserve exact local sources, including pending/quarantined evidence, without granting them admission. */
export async function createWorkspaceHistoryRecoveryEvidence(workspaceId: string, ensureCurrent: () => void, personId?: string) {
  if (!workspaceId || workspaceId.length > 256 || typeof ensureCurrent !== "function") throw new Error("Invalid recovery workspace")
  ensureCurrent()
  const database = await openWorkspaceJournal()
  let last: { revision: string; fingerprint: string } | undefined
  const fingerprint = async (row?: StoredWorkspaceRevision) => {
    if (!row?.workspaceEngine) return canonicalizeJson(row ?? null)
    if (last?.revision === row.revision) return last.fingerprint
    const { workspaceEngine, revision, editorHeads, ...metadata } = row
    await initPolicy()
    const value = canonicalizeJson({ metadata, editorHeads,
      configuration: workspaceEngine.configuration, authority: workspaceEngine.authorityFingerprint,
      evidence: workspace_recovery_evidence_digest(workspaceEngine.bytes) })
    last = { revision, fingerprint: value }
    return value
  }
  const capturedRevision = await readWorkspaceRevisionRecord(workspaceId, database)
  const revision = await fingerprint(capturedRevision)
  ensureCurrent()
  const assertUnchanged = async (stage = "external-check", counts: { records?: number; bytes?: number } = {}) => {
    ensureCurrent()
    const actualRevision = last && await defaultStorage.readWorkspaceRevision(workspaceId) === last.revision
      ? last.fingerprint : await fingerprint(await readWorkspaceRevisionRecord(workspaceId, database))
    ensureCurrent()
    if (actualRevision !== revision) {
      meshTrace("workspace.recovery.evidence.changed", {
        stage,
        expectedRevisionDigest: await sha256Base64Url(encoder.encode(revision)),
        actualRevisionDigest: await sha256Base64Url(encoder.encode(actualRevision)),
        ...counts,
      }, "warn")
      throw new Error("Workspace changed during private recovery export; retry when changes settle")
    }
  }
  const page = async (store: typeof STORES[number], after?: IDBValidKey) => {
    ensureCurrent()
    const transaction = database.transaction(store, "readonly"), done = transactionDone(transaction)
    const pendingRows = new Promise<Array<{ id: IDBValidKey; value: unknown }>>((resolve, reject) => {
      const result: Array<{ id: IDBValidKey; value: unknown }> = []
      const request = transaction.objectStore(store).index("workspaceId").openCursor(IDBKeyRange.only(workspaceId))
      request.onerror = () => reject(request.error ?? new Error("Workspace recovery journal read failed"))
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) { resolve(result); return }
        if (after !== undefined && indexedDB.cmp(cursor.primaryKey, after) <= 0) {
          if (indexedDB.cmp(cursor.primaryKey, after) < 0) cursor.continuePrimaryKey(workspaceId, after)
          else cursor.continue()
          return
        }
        result.push({ id: structuredClone(cursor.primaryKey), value: cursor.value })
        if (result.length === 64) resolve(result)
        else cursor.continue()
      }
    })
    let rows: Array<{ id: IDBValidKey; value: unknown }>
    try { rows = await pendingRows; await done }
    catch (error) { await done.catch(() => undefined); throw error }
    ensureCurrent()
    return rows
  }
  async function* evidence(): AsyncGenerator<HistoryRecoveryEvidencePart> {
    let byteCount = 0, recordCount = 0
    let activeSnapshot: StoredWorkspaceSnapshot | undefined
    const original = personId && capturedRevision?.recoveryId
      ? (await readStoredWorkspaceRecoveryImport(personId, workspaceId, capturedRevision.recoveryId))?.journal : undefined
    const parts = function* (category: string, id: string, bytes: Uint8Array): Generator<HistoryRecoveryEvidencePart> {
      byteCount += bytes.byteLength
      if (byteCount > MAX_SOURCE_BYTES) throw new Error("Local workspace recovery evidence exceeds size limit")
      const partCount = Math.max(1, Math.ceil(bytes.byteLength / PART_BYTES))
      for (let partIndex = 0; partIndex < partCount; partIndex++) {
        ensureCurrent()
        yield { kind: "local-evidence-part", category, id, partIndex, partCount,
          data: toBase64Url(bytes.subarray(partIndex * PART_BYTES, (partIndex + 1) * PART_BYTES)) }
      }
    }
    const encodeRow = async function* (store: WorkspaceRecoveryStoreName, { id, value }: { id: IDBValidKey; value: unknown }) {
      if (++recordCount > 1_048_576) throw new Error("Too many local workspace recovery records")
      const rowId = await sha256Base64Url(encoder.encode(canonicalizeJson([store, id])))
      const binaries: Array<{ id: string; bytes: Uint8Array; path: string[] }> = []
      const metadata = await detachEvidenceValue(value, rowId, binaries, { count: 0 })
      for (const binary of binaries) yield* parts(`${store}-bytes`, binary.id, binary.bytes)
      yield* parts(`${store}-metadata`, rowId, encoder.encode(canonicalizeJson({ record: metadata,
        binaryFields: binaries.map(binary => ({ path: binary.path, id: binary.id, byteLength: binary.bytes.byteLength })) })))
      ensureCurrent()
    }
    async function* localRows(store: WorkspaceRecoveryStoreName) {
      if (!database.objectStoreNames.contains(store)) return
      let after: IDBValidKey | undefined
      for (;;) {
        await assertUnchanged(`before-${store}`, { records: recordCount, bytes: byteCount })
        const rows = store === "revisions"
          ? capturedRevision ? [{ id: capturedRevision.id, value: capturedRevision }] : []
          : await page(store, after)
        yield* rows
        after = rows.at(-1)?.id
        if (rows.length < 64) break
      }
    }
    async function* missingLineage(store: WorkspaceRecoveryStoreName, archiveIds: Set<IDBValidKey>) {
      if (store === "receivedBaselines" && activeSnapshot?.receivedHistory) {
        const lineage = await readWorkspaceEngineHistoryRows(workspaceId, capturedRevision?.workspaceEngine, activeSnapshot.savedAt)
        for (const row of lineage) if (!archiveIds.has(row.id)) yield* encodeRow(store, { id: row.id, value: row })
      }
    }
    for (const store of STORES) {
      const archiveIds = new Set<IDBValidKey>()
      const imported = engineStores.has(store) ? [] : original?.[store] ?? []
      const importedIds = new Set<IDBValidKey>(imported.map(row => row.id))
      for await (const row of localRows(store)) {
        if (store === "snapshots") activeSnapshot = row.value as StoredWorkspaceSnapshot
        if (store === "receivedBaselines") archiveIds.add(row.id)
        if (!importedIds.has(row.id)) yield* encodeRow(store, row)
      }
      yield* missingLineage(store, archiveIds)
      for (const row of imported) yield* encodeRow(store, row)
    }
    await assertUnchanged("complete", { records: recordCount, bytes: byteCount })
  }
  return { revision, evidence: evidence(), assertUnchanged }
}
