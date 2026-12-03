import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { canonicalizeJson } from "../domain/identity"
import type { StoredReceivedHistoryBaseline } from "../storageJournal"
import { readPeerHistoryProofs, type PeerHistoryPlaintextFetch } from "../product-replica"

export type StoredPeerHistoryProofs = { version: 1; objects: Array<{ objectId: string; bytes: Uint8Array }> }
const decoder = new TextDecoder("utf-8", { fatal: true })

/** This establishes Owner baseline authority. Public Rusty receipts are retained, without claiming ciphertext correspondence. */
export async function verifyPeerReceivedHistoryBaseline(input: {
  signedJson: Uint8Array; baselineDocument: Uint8Array; trustedScopeAuthority: unknown;
  previous?: WasmVerifiedReceivedHistoryBaseline | null; fetch: PeerHistoryPlaintextFetch; ensureCurrent(): void
}): Promise<WasmVerifiedReceivedHistoryBaseline> {
  input.ensureCurrent()
  const signedJson = new Uint8Array(input.signedJson), document = new Uint8Array(input.baselineDocument)
  const trusted = structuredClone(input.trustedScopeAuthority), previous = input.previous
  if (!signedJson.length || signedJson.length > 256 * 1024 || !document.length || document.length > 256 * 1024 * 1024) {
    throw new Error("Peer history bootstrap exceeds its signature or document bound")
  }
  const proofs = await readPeerHistoryProofs(signedJson, input.fetch, input.ensureCurrent)
  const basis = previous
    ? WasmStateCore.verifyOwnerAttestedPeerHistoryBaselineFromParent(signedJson, document, trusted, previous, proofs.objects, input.ensureCurrent)
    : WasmStateCore.verifyOwnerAttestedPeerHistoryBaseline(signedJson, document, trusted, proofs.objects, input.ensureCurrent)
  try { await proofs.guard(); return basis } catch (error) { basis.free(); throw error }
}

function captureStoredProofs(stored: StoredReceivedHistoryBaseline): Map<string, Uint8Array> {
  const evidence = (stored as StoredReceivedHistoryBaseline & { peerProofs?: StoredPeerHistoryProofs }).peerProofs
  if (!evidence || evidence.version !== 1 || !Array.isArray(evidence.objects) || evidence.objects.length > 16_384) {
    throw new Error("Saved peer history proof set is missing or unsupported")
  }
  const objects = new Map<string, Uint8Array>()
  let bytes = 0
  for (const record of evidence.objects) {
    if (!record || typeof record.objectId !== "string" || !(record.bytes instanceof Uint8Array) || objects.has(record.objectId)) {
      throw new Error("Saved peer history proof set is malformed")
    }
    bytes += record.bytes.length
    if (bytes > 64 * 1024 * 1024) throw new Error("Saved peer history proof set exceeds its byte bound")
    objects.set(record.objectId, record.bytes)
  }
  return objects
}

function verifyStoredMetadata(basis: WasmVerifiedReceivedHistoryBaseline, stored: StoredReceivedHistoryBaseline): void {
  const { payload } = basis.envelope() as { payload: { workspaceId: string; baselineId: string;
    storage?: { authority: { scopeId: string }; keyEpoch: number } } }
  if (payload.workspaceId !== stored.workspaceId || stored.baselineId && payload.baselineId !== stored.baselineId ||
      !matchesPeerStorage(payload.storage, stored) ||
      stored.controlJson && canonicalizeJson(JSON.parse(decoder.decode(stored.controlJson))) !==
        canonicalizeJson(JSON.parse(decoder.decode(basis.controlJson())))) throw new Error("Saved peer history metadata differs from its verified source")
}

function matchesPeerStorage(storage: { authority: { scopeId: string }; keyEpoch: number } | undefined,
  stored: StoredReceivedHistoryBaseline): boolean {
  return storage?.authority.scopeId === stored.scopeId && storage?.keyEpoch === stored.keyEpoch &&
    canonicalizeJson(storage?.authority ?? null) === canonicalizeJson(stored.pinnedStorage ?? null)
}

/** Restart always re-verifies bytes and signatures; the persisted row is never a trust token. */
export async function reverifyStoredPeerHistoryBaseline(input: {
  stored: StoredReceivedHistoryBaseline; trustedScopeAuthority: unknown; ensureCurrent(): void
}): Promise<WasmVerifiedReceivedHistoryBaseline> {
  input.ensureCurrent()
  const stored = structuredClone(input.stored)
  const objects = captureStoredProofs(stored)
  const basis = await verifyPeerReceivedHistoryBaseline({ signedJson: stored.signedJson, baselineDocument: stored.document,
    trustedScopeAuthority: input.trustedScopeAuthority, ensureCurrent: input.ensureCurrent,
    fetch: { ensureCurrent: input.ensureCurrent, read: async id => objects.get(id)?.slice() } })
  try { input.ensureCurrent(); verifyStoredMetadata(basis, stored); return basis }
  catch (error) { basis.free(); throw error }
}
