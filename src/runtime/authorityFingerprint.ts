import { sha256 } from "@noble/hashes/sha2.js"
import { toBase64Url } from "../domain/identityCrypto"
import type { WorkspaceAuthorityRecord, WorkspaceMeshCredential } from "../app/peer/peerStore"

/**
 * Stable projection of persisted authorization state. Peer presence and record timestamps
 * and empty optional collections do not affect policy; effective security values remain visible.
 */
export function workspaceAuthorityFingerprint(
  credentials: WorkspaceMeshCredential[],
  authorities: WorkspaceAuthorityRecord[],
): string {
  const credentialState = credentials.map(credential => {
    const security: Record<string, unknown> = { ...credential }
    delete security.transportSecret
    delete security.updatedAt
    return normalizeAuthorityDefaults(security)
  })
  const authorityState = authorities.map(authority => {
    const security: Record<string, unknown> = { ...authority }
    delete security.updatedAt
    return normalizeAuthorityDefaults(security)
  })
  const credentialsJson = sortedCanonical(credentialState).map(record => record.json).join(",")
  const authoritiesJson = sortedCanonical(authorityState).map(record => record.json).join(",")
  return `{"authorities":[${authoritiesJson}],"credentials":[${credentialsJson}]}`
}

/** Empty optional collections carry no grants, revocations, or prior owners. */
function normalizeAuthorityDefaults(security: Record<string, unknown>) {
  if (Array.isArray(security.ownerHistory) && security.ownerHistory.length === 0) delete security.ownerHistory
  if (security.catalog && typeof security.catalog === "object" && !Array.isArray(security.catalog)) {
    const catalog = { ...security.catalog } as Record<string, unknown>
    for (const key of ["departures", "deviceRevocations", "revocations", "ownershipTransfers", "successionVotes", "successionClaims"]) {
      if (Array.isArray(catalog[key]) && catalog[key].length === 0) delete catalog[key]
    }
    if (Object.values(catalog).some(value => value !== undefined)) security.catalog = catalog
    else delete security.catalog
  }
  const scope = security.scopeAuthoritySnapshot
  if (scope && typeof scope === "object" && !Array.isArray(scope)) {
    const { successionTransfers, ...rest } = scope as Record<string, unknown>
    if (Array.isArray(successionTransfers) && successionTransfers.length === 0)
      security.scopeAuthoritySnapshot = rest
  }
  return normalizeCertificateSets(security)
}

export class AuthorityFingerprintTracker {
  private current?: string

  update(next: string): boolean {
    if (this.current === next) return false
    this.current = next
    return true
  }
}

function sortedCanonical(values: unknown[]) {
  return values.map(value => ({ value, json: canonicalJson(value) })).sort((left, right) => left.json.localeCompare(right.json))
}

/** Omit unsigned undefined fields; certificate sets sort, while signed payloads retain their exact structure. */
function normalizeCertificateSets<T>(value: T): T {
  if (Array.isArray(value)) return (value as unknown[]).map(item => normalizeCertificateSets(item)) as T
  if (!value || typeof value !== "object") return value
  const record = value as Record<string, unknown>
  if ("signature" in record && "payload" in record) return value
  return Object.fromEntries(Object.entries(record).filter(([, item]) => item !== undefined).map(([key, item]) => [key,
    Array.isArray(item) && (key === "certificates" || key === "ownerCertificates")
      ? sortedCanonical(item as unknown[]).map(record => record.value) : normalizeCertificateSets(item)])) as T
}

export function canonicalAuthorityJson(value: unknown): string {
  return canonicalJson(normalizeCertificateSets(value))
}

export function scopeAuthorityFingerprint(scopeAuthoritySnapshot: unknown): string {
  return canonicalJson(normalizeAuthorityDefaults({ scopeAuthoritySnapshot }))
}

export function workspaceAdmissionKey(configuration: { localPerson: string; localDevice: string; localAccessEpoch: number; archiveAuthority?: unknown },
  authorityFingerprint: string): string {
  const { localPerson, localDevice, localAccessEpoch, archiveAuthority } = configuration
  const basis = JSON.stringify([localPerson, localDevice, localAccessEpoch, authorityFingerprint, scopeAuthorityFingerprint(archiveAuthority)])
  return toBase64Url(sha256(new TextEncoder().encode(basis)))
}

export function authorityValidationFingerprint(authority: object | null): string {
  if (!authority) return "null"
  // Peer refreshes advance the storage timestamp without changing rights.
  // Keep every security field in the race guard, including unknown future fields.
  const rights: Record<string, unknown> = { ...authority }
  delete rights.updatedAt
  return canonicalJson(normalizeAuthorityDefaults(rights))
}

/**
 * Stored admission fingerprints predate canonical empty scope-history defaults.
 * Accept exactly those equivalent representations without replacing signed data.
 */
export function matchesWorkspaceAdmissionAuthority(saved: string, current: string): boolean {
  if (saved === current) return true
  try {
    const normalize = (fingerprint: string) => {
      const { authority, credential, ...extra } = JSON.parse(fingerprint) as
        { authority: unknown; credential: string; [key: string]: unknown }
      const record: unknown = JSON.parse(credential)
      return canonicalAuthorityJson({ ...extra, authority, credential: record && typeof record === "object" && !Array.isArray(record)
        ? normalizeAuthorityDefaults(record as Record<string, unknown>) : record })
    }
    return normalize(saved) === normalize(current)
  } catch { return false }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}
