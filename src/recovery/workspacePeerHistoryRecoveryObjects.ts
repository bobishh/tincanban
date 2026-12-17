import { openPrivateRecoveryStore } from "./workspaceHistoryRecoveryJournal"
import { canonicalizeJson, fromBase64Url, sha256Base64Url, toBase64Url } from "../domain/identity"

const STORE = "records"
export const MAX_ARCHIVE_OBJECT_BYTES = 256 * 1024
export const MAX_OBJECTS = 1_048_576
export const MAX_BYTES = 512 * 1024 * 1024
const MAX_BATCH_OBJECTS = 512
const MAX_BATCH_BYTES = 1024 * 1024
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true })
type PeerSource = { version: 1; workspaceId: string; baselineId: string; signedJson: string }
type CachedPeerObject = { kind: "workspace-peer-history-recovery-object"; version: 1; personId: string; workspaceId: string;
  baselineId: string; objectId: string; digest: string; bytes: Uint8Array }
type DecodedPeerHistory = { journal: { receivedBaselines: Array<{ id: string; value: unknown }> }; auxiliary: Map<string, unknown> }

function validBinding(personId: string, workspaceId: string, baselineId?: string, objectId?: string): void {
  if (typeof personId !== "string" || !personId || personId.length > 512 || typeof workspaceId !== "string" ||
      !workspaceId || workspaceId.length > 256 || baselineId !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(baselineId) ||
      objectId !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(objectId)) throw new Error("Invalid peer history recovery binding")
}
function peerObjectKey(auxiliaryKey: string): { baselineId: string; objectId: string } {
  const match = /^peer-history-object\/([A-Za-z0-9_-]{43}):([A-Za-z0-9_-]{43})$/.exec(auxiliaryKey)
  if (!match) throw new Error("Invalid peer history recovery object key")
  return { baselineId: match[1]!, objectId: match[2]! }
}
function captureSource(value: unknown, workspaceId: string, baselineId: string): PeerSource {
  const source = structuredClone(value) as PeerSource
  if (!validSourceShape(source, workspaceId, baselineId)) throw new Error("Invalid peer history recovery source")
  const signed = fromBase64Url(source.signedJson)
  if (!signed.length || signed.length > MAX_ARCHIVE_OBJECT_BYTES || toBase64Url(signed) !== source.signedJson) throw new Error("Invalid peer history recovery signature bytes")
  let envelope: unknown
  try { envelope = JSON.parse(decoder.decode(signed)) } catch { throw new Error("Invalid peer history recovery signature bytes") }
  const payload = envelope && typeof envelope === "object" && !Array.isArray(envelope)
    ? (envelope as Record<string, unknown>).payload : undefined
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      (payload as Record<string, unknown>).workspaceId !== workspaceId ||
      (payload as Record<string, unknown>).baselineId !== baselineId) throw new Error("Peer recovery source routing mismatch")
  return source
}
function validSourceShape(source: PeerSource, workspaceId: string, baselineId: string): boolean {
  return Boolean(source && typeof source === "object" && !Array.isArray(source) && Object.keys(source).length === 4 &&
    source.version === 1 && source.workspaceId === workspaceId && source.baselineId === baselineId &&
    typeof source.signedJson === "string" && source.signedJson.length <= Math.ceil(256 * 1024 * 4 / 3) &&
    /^[A-Za-z0-9_-]+$/.test(source.signedJson))
}
async function keyFor(personId: string, workspaceId: string, baselineId: string, objectId: string): Promise<string> {
  const digest = await sha256Base64Url(encoder.encode(canonicalizeJson([personId, workspaceId, baselineId, objectId])))
  return `workspace-recovery.peer-object.v1.${digest}`
}
function exactOriginalSource(decoded: DecodedPeerHistory, source: PeerSource, baselineId: string): void {
  const original = decoded.journal.receivedBaselines.find(row => {
    const value = row.value as { id?: unknown; workspaceId?: unknown; baselineId?: unknown; state?: unknown; signedJson?: unknown }
    const stagedWithoutCachedId = value?.baselineId === undefined && value.state === "staged" &&
      typeof value.id === "string" && value.id.startsWith(`${source.workspaceId}:staged:`)
    return value?.workspaceId === source.workspaceId && (value.baselineId === baselineId || stagedWithoutCachedId) &&
      value.signedJson instanceof Uint8Array
  })?.value as { signedJson: Uint8Array } | undefined
  const encoded = fromBase64Url(source.signedJson)
  if (!original || original.signedJson.length !== encoded.length || original.signedJson.some((byte, index) => byte !== encoded[index])) {
    throw new Error("Peer recovery source is not the exact saved baseline signature")
  }
}

/** Retain only validated opaque peer archive bytes; this cache grants no baseline or authorization authority. */
export async function retainDecodedPeerHistoryRecovery(personId: string, workspaceId: string, decodedValue: DecodedPeerHistory,
  ensureCurrent: () => void): Promise<void> {
  validBinding(personId, workspaceId)
  validateDecodedPeerRecovery(decodedValue, ensureCurrent)
  const auxiliary = await capturePeerRecoveryAuxiliary(personId, workspaceId, decodedValue, ensureCurrent)
  await persistPeerRecoveryObjects(personId, workspaceId, auxiliary, ensureCurrent)
}
function validateDecodedPeerRecovery(value: DecodedPeerHistory, ensureCurrent: () => void): void {
  if (!value || !(value.auxiliary instanceof Map) || !value.journal || !Array.isArray(value.journal.receivedBaselines) ||
      typeof ensureCurrent !== "function") throw new Error("Invalid decoded peer history recovery evidence")
  ensureCurrent()
}
async function capturePeerRecoveryAuxiliary(personId: string, workspaceId: string, decoded: DecodedPeerHistory,
  ensureCurrent: () => void): Promise<Map<string, unknown>> {
  const auxiliary = collectPeerEvidence(personId, workspaceId, decoded)
  assertPeerEvidenceSources(auxiliary)
  for (const [key, value] of auxiliary) {
    if (!key.startsWith("peer-history-object/")) continue
    if (!(value instanceof Uint8Array) || await sha256Base64Url(value) !== peerObjectKey(key).objectId) {
      throw new Error("Peer history recovery object hash mismatch")
    }
    ensureCurrent()
  }
  return auxiliary
}
function collectPeerEvidence(personId: string, workspaceId: string, decoded: DecodedPeerHistory): Map<string, unknown> {
  const auxiliary = new Map<string, unknown>()
  let totalBytes = 0, objectCount = 0
  for (const [key, value] of decoded.auxiliary) {
    if (typeof key !== "string" || !key.startsWith("peer-history-")) continue
    if (key.startsWith("peer-history-object/")) {
      const { baselineId, objectId } = peerObjectKey(key)
      validBinding(personId, workspaceId, baselineId, objectId)
      if (!(value instanceof Uint8Array) || value.length > MAX_ARCHIVE_OBJECT_BYTES || ++objectCount > MAX_OBJECTS ||
          (totalBytes += value.length) > MAX_BYTES) throw new Error("Invalid peer history recovery object bytes")
      auxiliary.set(key, value.slice())
      continue
    }
    if (!key.startsWith("peer-history-source/")) throw new Error("Unknown peer history recovery evidence")
    const baselineId = key.slice("peer-history-source/".length)
    validBinding(personId, workspaceId, baselineId)
    const source = captureSource(value, workspaceId, baselineId)
    exactOriginalSource(decoded, source, baselineId)
    auxiliary.set(key, source)
  }
  return auxiliary
}
function assertPeerEvidenceSources(auxiliary: Map<string, unknown>): void {
  for (const key of auxiliary.keys()) {
    if (!key.startsWith("peer-history-object/")) continue
    const { baselineId } = peerObjectKey(key)
    if (!auxiliary.has(`peer-history-source/${baselineId}`)) throw new Error("Peer history recovery object has no retained source")
  }
}
/** Local capture and recovered copies share the same content-addressed archive store. */
export async function retainLocalPeerHistoryArchive(personId: string, workspaceId: string, baselineId: string,
  objects: ReadonlyMap<string, Uint8Array>, ensureCurrent: () => void): Promise<void> {
  validBinding(personId, workspaceId, baselineId)
  if (!objects.size || objects.size > MAX_OBJECTS) throw new Error("Invalid local history archive size")
  await persistPeerRecoveryObjects(personId, workspaceId, peerArchiveEntries(baselineId, objects), ensureCurrent)
}

function* peerArchiveEntries(baselineId: string, objects: ReadonlyMap<string, Uint8Array>): Iterable<[string, Uint8Array]> {
  let total = 0
  for (const [objectId, bytes] of objects) {
    total += bytes.byteLength
    if (total > MAX_BYTES || bytes.byteLength > MAX_ARCHIVE_OBJECT_BYTES) throw new Error("Local history archive exceeds its size limit")
    yield [`peer-history-object/${baselineId}:${objectId}`, bytes]
  }
}

async function persistPeerRecoveryObjects(personId: string, workspaceId: string, auxiliary: Iterable<[string, unknown]>,
  ensureCurrent: () => void): Promise<void> {
  ensureCurrent()
  const database = openPrivateRecoveryStore()
  const batch: Array<{ baselineId: string; objectId: string; bytes: Uint8Array }> = []
  let batchBytes = 0
  for (const [key, bytes] of auxiliary) {
    if (!key.startsWith("peer-history-object/")) continue
    if (!(bytes instanceof Uint8Array)) throw new Error("Invalid peer history recovery object bytes")
    if (batch.length && (batch.length >= MAX_BATCH_OBJECTS || batchBytes + bytes.byteLength > MAX_BATCH_BYTES)) {
      await persistBatch()
      batch.length = 0
      batchBytes = 0
    }
    batch.push({ ...peerObjectKey(key), bytes })
    batchBytes += bytes.byteLength
  }
  if (batch.length) await persistBatch()

  async function persistBatch() {
    const records = await Promise.all(batch.map(async ({ baselineId, objectId, bytes }) => {
      const [digest, key] = await Promise.all([sha256Base64Url(bytes), keyFor(personId, workspaceId, baselineId, objectId)])
      if (digest !== objectId) throw new Error("Peer history archive object hash changed")
      const value: CachedPeerObject = { kind: "workspace-peer-history-recovery-object", version: 1, personId,
        workspaceId, baselineId, objectId, digest, bytes }
      return { key, value }
    }))
    ensureCurrent()
    await database.updateRecords(STORE, records.map(record => record.key), current => {
      ensureCurrent()
      const writes: typeof records = []
      records.forEach((record, index) => {
        const old = current[index] as CachedPeerObject | undefined
        const { value } = record
        if (old === undefined) writes.push(record)
        else if (!old || old.kind !== value.kind || old.version !== value.version || old.personId !== value.personId ||
          old.workspaceId !== value.workspaceId || old.baselineId !== value.baselineId || old.objectId !== value.objectId ||
          old.digest !== value.digest || !(old.bytes instanceof Uint8Array) || old.bytes.length !== value.bytes.length ||
          old.bytes.some((byte, index) => byte !== value.bytes[index])) throw new Error("Immutable peer history recovery object changed")
      })
      return { writes, result: undefined }
    })
    ensureCurrent()
  }
}

/** Read exact retained bytes by local identity, workspace, and original baseline/object IDs. */
export async function readPeerHistoryRecoveryObject(personId: string, workspaceId: string, baselineId: string,
  objectId: string, ensureCurrent: () => void): Promise<Uint8Array | undefined> {
  validBinding(personId, workspaceId, baselineId, objectId)
  if (typeof ensureCurrent !== "function") throw new Error("Invalid peer history recovery guard")
  ensureCurrent()
  const key = await keyFor(personId, workspaceId, baselineId, objectId)
  ensureCurrent()
  const stored = await openPrivateRecoveryStore().get<unknown>(STORE, key)
  ensureCurrent()
  if (stored === undefined) return undefined
  const value = structuredClone(stored) as CachedPeerObject
  if (!value || value.kind !== "workspace-peer-history-recovery-object" || value.version !== 1 || value.personId !== personId ||
      value.workspaceId !== workspaceId || value.baselineId !== baselineId || value.objectId !== objectId ||
      !(value.bytes instanceof Uint8Array) || value.bytes.length > MAX_ARCHIVE_OBJECT_BYTES ||
      await sha256Base64Url(value.bytes) !== objectId || value.digest !== objectId) {
    throw new Error("Stored peer history recovery object failed integrity validation")
  }
  ensureCurrent()
  return value.bytes.slice()
}
