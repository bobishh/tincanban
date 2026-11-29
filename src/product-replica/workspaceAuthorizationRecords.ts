import type { WorkspaceAuthority } from "@meta-uber/mesh-workspace"
import type { WasmIdentityCrypto } from "@meta-uber/mesh-transport/wasm"
import { canonicalizeJson, type SignedEnvelope } from "../domain/identityCrypto"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import type { StandingAutomationWorkspaceGrant } from "@meta-uber/mesh-workspace"
import type { RustyAutomationOperationEvidence } from "@meta-uber/mesh-replication/rusty-automation-credentials"

export type WorkspaceChangeAuthorization = {
  signed: SignedEnvelope<{ kind: "workspace-changes"; version: 1; workspaceId: string; hashes: string[]; personId: string; deviceId: string }>
  publicKey: string
  certificates: DeviceCertificate[]
  grant?: WorkspaceGrant | StandingAutomationWorkspaceGrant
  automationOperation?: RustyAutomationOperationEvidence
  ownerPublicKey: string
  ownerCertificates: DeviceCertificate[]
}

function canonicalChoice<T>(left: T, right: T): T {
  return canonicalizeJson(left) <= canonicalizeJson(right) ? left : right
}

function mergeCertificates(left: DeviceCertificate[] | undefined, right: DeviceCertificate[] | undefined): DeviceCertificate[] {
  const merged = new Map<string, DeviceCertificate>()
  for (const certificate of [...(left ?? []), ...(right ?? [])]) {
    const current = merged.get(certificate.signature)
    merged.set(certificate.signature, current ? canonicalChoice(current, certificate) : certificate)
  }
  return [...merged.values()].sort((a, b) => a.signature.localeCompare(b.signature))
}

function mergeRequiredText(left: string | undefined, right: string | undefined): string {
  if (!left) return right ?? ""
  if (!right) return left
  return canonicalChoice(left, right)
}

function mergeAuthorization(current: WorkspaceChangeAuthorization, incoming: WorkspaceChangeAuthorization): WorkspaceChangeAuthorization {
  return { signed: canonicalChoice(current.signed, incoming.signed), publicKey: canonicalChoice(current.publicKey, incoming.publicKey),
    certificates: mergeCertificates(current.certificates, incoming.certificates),
    ...(current.grant || incoming.grant ? { grant: current.grant && incoming.grant ? canonicalChoice(current.grant, incoming.grant) : current.grant ?? incoming.grant } : {}),
    ...(current.automationOperation ? { automationOperation: current.automationOperation } : {}),
    ownerPublicKey: mergeRequiredText(current.ownerPublicKey, incoming.ownerPublicKey),
    ownerCertificates: mergeCertificates(current.ownerCertificates, incoming.ownerCertificates) }
}

function authorizationVariantKey(record: WorkspaceChangeAuthorization): string {
  return `${record.signed.signature}:${canonicalizeJson(record.grant ?? null)}:${canonicalizeJson(record.automationOperation ?? null)}`
}

export function mergeAuthorizationRecords(existing: WorkspaceChangeAuthorization[], incoming: WorkspaceChangeAuthorization[]) {
  const result = new Map<string, WorkspaceChangeAuthorization>()
  for (const record of [...existing, ...incoming]) {
    const key = authorizationVariantKey(record)
    const current = result.get(key)
    result.set(key, current ? mergeAuthorization(current, record) : {
      ...record,
      certificates: mergeCertificates([], record.certificates),
      ownerCertificates: mergeCertificates([], record.ownerCertificates),
    })
  }
  return [...result.values()].sort((left, right) => left.signed.signature.localeCompare(right.signed.signature) ||
    canonicalizeJson(left.grant ?? null).localeCompare(canonicalizeJson(right.grant ?? null)) ||
    canonicalizeJson(left.automationOperation ?? null).localeCompare(canonicalizeJson(right.automationOperation ?? null)))
}

/** Different devices can reorder. The verifier selects the first certificate per device. */
export function orderedDeviceCertificates(certificates: DeviceCertificate[]) {
  return (certificates ?? []).slice().sort((left, right) => left.payload.deviceId.localeCompare(right.payload.deviceId))
}

/** Adding a device preserves old proof chains. Replacing any existing device evidence does not. */
export function retainsOwnerProofCertificates(previous: WorkspaceAuthority, next: WorkspaceAuthority,
  verifyCertificateChain: typeof WasmIdentityCrypto.verifyDeviceCertificateChain) {
  if (previous.personId !== next.personId || previous.publicKey !== next.publicKey) return false
  const before = orderedDeviceCertificates(previous.certificates)
  const after = orderedDeviceCertificates(next.certificates)
  const previousDevices = new Set(before.map(certificate => certificate.payload.deviceId))
  const retained = after.filter(certificate => previousDevices.has(certificate.payload.deviceId))
  if (canonicalizeJson(before) !== canonicalizeJson(retained)) return false
  const identity = { personId: next.personId, publicKey: next.publicKey, displayName: "" }
  try {
    for (const certificate of after) {
      const deviceId = certificate.payload.deviceId
      if (!previousDevices.has(deviceId))
        verifyCertificateChain(identity, deviceId,
          [certificate, ...after.filter(other => other !== certificate)])
    }
    return true
  } catch { return false }
}

function proofCredentials({ publicKey, certificates, grant, automationOperation }: WorkspaceChangeAuthorization) {
  return { publicKey, certificates: orderedDeviceCertificates(certificates), grant: grant ?? null,
    automationOperation: automationOperation ?? null }
}

export function admissionProofIdentity(record: WorkspaceChangeAuthorization) {
  return canonicalizeJson({ signed: record.signed, ...proofCredentials(record) })
}

export function authorityCertificateEvidence(records: unknown[], admittedOwners: WorkspaceAuthority[]) {
  const issuers = new Map<string, { ownerPublicKey: string; ownerCertificates: WorkspaceChangeAuthorization["ownerCertificates"] }>()
  // Older snapshots can omit a certificate that the verified frontier already carried.
  for (const owner of admittedOwners) {
    const evidence = { ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates }
    issuers.set(canonicalizeJson(evidence), evidence)
  }
  for (const item of records as WorkspaceChangeAuthorization[]) {
    if (!item.ownerPublicKey || !item.ownerCertificates?.length || item.ownerCertificates.length > 32) continue
    const owner = { ownerPublicKey: item.ownerPublicKey, ownerCertificates: item.ownerCertificates }
    issuers.set(canonicalizeJson(owner), owner)
  }
  return [...issuers.values()]
}

export function restoreVerifiedWireRecords(verifiedInputs: WorkspaceChangeAuthorization[], verifiedRecords: WorkspaceChangeAuthorization[]) {
  const originals = new Map<string, WorkspaceChangeAuthorization>()
  const verifiedProofKey = (record: WorkspaceChangeAuthorization) => canonicalizeJson({
    signed: record.signed, ...proofCredentials(record), certificates: record.certificates,
  })
  for (const record of verifiedInputs) {
    const key = verifiedProofKey(record)
    if (!originals.has(key)) originals.set(key, record)
  }
  return verifiedRecords.map(verified => {
    const original = originals.get(verifiedProofKey(verified))
    // Keep the exact verified wire record, including its owner-chain metadata
    // and the omission of optional fields. Rust emits explicit nulls for them.
    return original ?? verified
  })
}
