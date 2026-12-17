import { sha256Base64Url } from "@meta-uber/mesh-identity"
import { readArchiveIndex, type ArchiveIndexRoot, type ArchiveObjectReadBinding, type ArchiveObjectStore,
  type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"

type PeerHistoryPlaintextFetch = {
  ensureCurrent(): void | Promise<void>
  read(objectId: string, binding?: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
}
type PeerRoute = { workspaceId: string; historyEpoch: number; archive: { context: ArchiveTreeContext; root: ArchiveIndexRoot; sourceGenesis?: string }; sourceHeads: string[] }
const decoder = new TextDecoder("utf-8", { fatal: true })

function parsePeerRoute(signedJson: Uint8Array): PeerRoute {
  const decoded = JSON.parse(decoder.decode(signedJson)) as unknown
  if (!isRecord(decoded) || !isRecord(decoded.payload)) throw new Error("Peer history envelope is malformed")
  const payload = decoded.payload
  if (typeof payload.workspaceId !== "string" || !Number.isSafeInteger(payload.historyEpoch) ||
      !isRecord(payload.archive) || !isRecord(payload.archive.context) || !isRecord(payload.archive.root) || !Array.isArray(payload.sourceHeads)) {
    throw new Error("Peer history bootstrap routing is invalid")
  }
  validatePeerRoute(payload as unknown as PeerRoute)
  return payload as unknown as PeerRoute
}

function validatePeerRoute(payload: PeerRoute) {
  const context = payload.archive.context
  const root = payload.archive.sourceGenesis
  if ((root !== undefined && (typeof root !== "string" || !/^[a-f0-9]{64}$/.test(root))) ||
      context.workspaceId !== payload.workspaceId || context.historyEpoch !== payload.historyEpoch || context.indexId !== "catalogue" ||
      !payload.sourceHeads.every((hash: unknown) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)) || payload.sourceHeads.length > 256) {
    throw new Error("Peer history bootstrap routing is invalid")
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function createProofStore(fetch: PeerHistoryPlaintextFetch, ensureCurrent: () => void, maximumProofBytes: number) {
  const objects = new Map<string, Uint8Array>()
  let byteCount = 0
  const guard = async () => { ensureCurrent(); await fetch.ensureCurrent(); ensureCurrent() }
  const store: ArchiveObjectStore = {
    async read(id, maximumBytes, binding) {
      await guard()
      const retained = objects.get(id)
      if (retained) return retained.slice()
      if (!binding || maximumBytes > 64 * 1024) throw new Error("Peer bootstrap may read only bounded proof pages and records")
      const result = await fetch.read(id, structuredClone(binding))
      await guard()
      if (!(result instanceof Uint8Array)) throw new Error("Peer history proof is unavailable")
      const bytes = result.slice()
      if (bytes.length > maximumBytes || await sha256Base64Url(bytes) !== id) throw new Error("Peer history plaintext proof hash changed")
      await guard()
      byteCount += bytes.length
      if (byteCount > maximumProofBytes || objects.size >= 16_384) throw new Error("Peer history proof set exceeds its bootstrap bound")
      objects.set(id, bytes)
      return bytes.slice()
    },
    async write() { throw new Error("Peer history bootstrap is read only") },
  }
  return { objects, store, guard }
}

async function readRequiredProofs(context: ArchiveTreeContext, root: ArchiveIndexRoot, store: ArchiveObjectStore,
  sourceHeads: string[], guard: () => Promise<void>): Promise<void> {
  for (const key of ["control", "document", ...sourceHeads.map(hash => `change/${hash}`)]) {
    await guard()
    const page = await readArchiveIndex(context, root, store, { prefix: key, limit: 2 })
    const entry = page.entries.find(candidate => candidate.key === key)
    if (!entry) throw new Error("Peer history omits a required signed archive path")
    const bytes = await store.read(entry.objectId, 64 * 1024,
      { ...context, objectKind: "record", partIndex: 0, partCount: 1 })
    if (!bytes) throw new Error("Peer history source record is unavailable")
  }
}

export async function readPeerHistoryProofs(signedJson: Uint8Array, fetch: PeerHistoryPlaintextFetch,
  ensureCurrent: () => void, maximumProofBytes = 64 * 1024 * 1024) {
  const route = parsePeerRoute(signedJson)
  const proofs = createProofStore(fetch, ensureCurrent, maximumProofBytes)
  const { context, root, sourceGenesis } = route.archive
  const heads = sourceGenesis ? [...new Set([...route.sourceHeads, sourceGenesis])] : route.sourceHeads
  await readRequiredProofs(context, root, proofs.store, heads, proofs.guard)
  await proofs.guard()
  return proofs
}
