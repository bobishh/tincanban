/** Compare JSON payloads without serializing or hashing historical proof arrays. */
import type { IncomingAuthorizationBundle, WorkspaceAdmissionResult } from "./product-replica"
export type VerifiedIncomingAdmission = Pick<WorkspaceAdmissionResult, "decisions" | "admittedHashes" | "verifiedAuthorizations">
export function equalIncomingPacket(left: { bytes: Uint8Array; authorization: unknown }, right: { bytes: Uint8Array; authorization: unknown }) {
  return right.bytes.buffer instanceof ArrayBuffer && equalBytes(left.bytes, right.bytes) &&
    equalJson(left.authorization, right.authorization)
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let offset = 0
  if (left.byteOffset % 4 === 0 && right.byteOffset % 4 === 0) {
    const words = Math.floor(left.length / 4)
    const a = new Uint32Array(left.buffer, left.byteOffset, words)
    const b = new Uint32Array(right.buffer, right.byteOffset, words)
    for (let index = 0; index < words; index++) if (a[index] !== b[index]) return false
    offset = words * 4
  }
  for (; offset < left.length; offset++) if (left[offset] !== right[offset]) return false
  return true
}

/** Unknown hashes or discarded proof variants must be checked again when local history grows. */
export function fullyVerifiedIncomingInput(raw: unknown, admission: VerifiedIncomingAdmission) {
  if (!admission.decisions || admission.decisions.some(decision => decision.status.type !== "admitted")) return false
  const bundle = raw as IncomingAuthorizationBundle
  const records = bundle.version === 1 ? bundle.records : bundle.pages.flat()
  const admitted = new Set(admission.admittedHashes)
  return records.every(record => {
    const proof = record as { signed: { payload: { hashes: string[] } } }
    return proof.signed.payload.hashes.every(hash => admitted.has(hash)) &&
      admission.verifiedAuthorizations.some(verified => equalJson(withNormalizedGrant(record), withNormalizedGrant(verified)))
  })
}

function withNormalizedGrant(record: unknown) {
  const proof = record as { grant?: unknown }
  return { ...proof, grant: proof.grant ?? null }
}

function equalJson(left: unknown, right: unknown, signed = false, key = ""): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left)) return equalArray(left as unknown[], right, signed, key)
  if (!plainObject(left) || !plainObject(right)) return false
  const keys = Object.keys(left)
  const envelope = signed || (Object.hasOwn(left, "signature") && Object.hasOwn(left, "payload"))
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key], envelope, key))
}

function equalArray(left: unknown[], right: unknown, signed: boolean, key: string) {
  if (!Array.isArray(right) || left.length !== right.length) return false
  const values: unknown[] = right
  if (signed || (key !== "certificates" && key !== "ownerCertificates"))
    return left.every((value, index) => equalJson(value, values[index], signed))
  const used = new Set<number>()
  return left.every(value => {
    const index = values.findIndex((candidate, index) => !used.has(index) && equalJson(value, candidate))
    if (index < 0) return false
    used.add(index)
    return true
  })
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}
