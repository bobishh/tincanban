import { initializeAutomerge } from "../crdt"
import { initializePolicyBrowserRuntime } from "../iroh"
import { verifyReceivedWireHistoryBaseline } from "../product-replica"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import { createHistoryArchiveReader } from "./historyArchiveReader"
import { verifyPeerReceivedHistoryBaseline, reverifyStoredPeerHistoryBaseline } from "./peerHistoryBaselineReceiver"
import { callHistoryWorkerHost } from "./peerHistoryArchiveWorkerContract"
import type { ArchivedHistoryHostCall, ArchivedHistoryJob, ArchivedHistoryResponse, ArchivedHistorySource } from "./workspaceArchivedHistoryClient"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ArchivedHistoryJob>) => void) | null
  postMessage(response: ArchivedHistoryResponse): void
}
type Reader = Awaited<ReturnType<typeof openReader>>
const readers = new Map<string, Reader>()
const ensureCurrent = () => {}

scope.onmessage = ({ data }) => {
  void processRequest(data).then(result => scope.postMessage({ result }),
    error => scope.postMessage({ error: error instanceof Error ? error.message : String(error) }))
    .finally(() => data.host.close())
}

async function processRequest(request: ArchivedHistoryJob) {
  await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
  const { host, sourceId, trustedScopeAuthority } = request
  const guard = () => callHost<void>(host, { kind: "guard" })
  await guard()
  const current = await readerFor(sourceId, host, trustedScopeAuthority)
  let result: Exclude<ArchivedHistoryResponse, { error: string }>["result"]
  if (request.kind === "archived-history-list") {
    const page = await current.reader.listEntity(request.entityId, { after: request.after, limit: 64 })
    result = { page, previousBaselineId: page.nextAfter ? undefined : previousBaselineId(current.basis) }
  } else if (request.kind === "archived-history-version") {
    result = await current.reader.readItemVersion(request.entityId, request.hash)
  } else {
    const parent = await readerFor(request.parentId, host, trustedScopeAuthority)
    const envelope = parent.basis.envelope() as { payload?: { baselineId?: unknown; historyEpoch?: unknown } }
    if (envelope.payload?.baselineId !== request.baselineId || envelope.payload.historyEpoch !== request.childEpoch - 1) {
      throw new Error("Native retained baseline is not the signed parent")
    }
    current.basis.verifyPreviousBaseline(parent.basis)
    result = true
  }
  await guard()
  return result
}

async function readerFor(sourceId: string, host: MessagePort, trustedScopeAuthority: unknown): Promise<Reader> {
  const current = readers.get(sourceId)
  const next = current ?? await openReader(sourceId, host, trustedScopeAuthority)
  next.host = host
  readers.delete(sourceId)
  readers.set(sourceId, next)
  if (readers.size > 2) {
    const first = readers.entries().next().value!
    first[1].reader.dispose()
    first[1].basis.free()
    readers.delete(first[0])
  }
  return next
}

async function openReader(sourceId: string, host: MessagePort, trustedScopeAuthority: unknown) {
  const transport = { host }
  const guard = () => callHost<void>(transport.host, { kind: "guard" })
  const source = await callHost<ArchivedHistorySource>(host, { kind: "source", sourceId })
  const peerFetch = { ensureCurrent: guard, read: (objectId: string, binding?: ArchiveObjectReadBinding) => {
    if (!binding) throw new Error("Archived peer history requires an exact source binding")
    return callHost<Uint8Array | undefined>(transport.host, { kind: "read", sourceId, objectId, binding })
  } }
  const fetch = { ensureCurrent: guard, download: (objectId: string) =>
    callHost<EncryptedArchiveObject>(transport.host, { kind: "download", sourceId, objectId }) }
  try {
    const basis = source.kind === "rusty"
      ? await verifyReceivedWireHistoryBaseline({ wire: source.wire, scope: source.scope,
        pinnedStorage: source.pinnedStorage, trustedScopeAuthority, fetch, ensureCurrent })
      : source.kind === "stored-peer"
        ? await reverifyStoredPeerHistoryBaseline({ stored: source.row, trustedScopeAuthority, ensureCurrent })
        : await verifyPeerReceivedHistoryBaseline({ signedJson: source.signedJson, baselineDocument: source.document,
          trustedScopeAuthority, fetch: peerFetch, ensureCurrent })
    try {
      const reader = createHistoryArchiveReader(source.scope
        ? { basis, scope: source.scope, fetch, ensureCurrent }
        : { basis, peerFetch, ensureCurrent })
      return { get host() { return transport.host }, set host(port: MessagePort) { transport.host = port }, basis, reader }
    } catch (error) { basis.free(); throw error }
  } finally { source.scope?.key.fill(0) }
}

function callHost<T>(host: MessagePort, call: ArchivedHistoryHostCall) {
  return callHistoryWorkerHost<T>(host, call)
}

function previousBaselineId(basis: Reader["basis"]): string | undefined {
  const envelope = basis.envelope() as { payload?: { previousBaselineId?: unknown } }
  const id = envelope.payload?.previousBaselineId
  if (id === null || id === undefined) return undefined
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw new Error("Native history lineage is malformed")
  return id
}
