import * as Automerge from "@automerge/automerge/slim"
import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { importWorkspaceHistory } from "./workspaceHistoryImport"
import type { IncomingAuthorizationBundle, WorkspaceWriteAuthorityEvidence } from "./workspaceAdmission"

/** Rebuild signed ownership evidence for the headless replica's explicit recovery.
 * @public Used by the automation Worker package.
 */
export function admitHistoricalAutomationAuthority(input: {
  workspaceId: string; epoch: number; bytes: Uint8Array; authorization: unknown; receivedBasis?: WasmVerifiedReceivedHistoryBaseline
}) {
  const captured = { ...input, bytes: input.bytes.slice(), authorization: structuredClone(input.authorization) }
  const bundle = historicalBundle(captured.authorization)
  const document = Automerge.load<WorkspaceDocumentV2>(captured.bytes)
  try {
    const records = bundle.version === 1 ? bundle.records : bundle.pages.flat()
    const authority = WasmStateCore.prepareWriteEvidence({ incoming: bundle.authority, known: null, records,
      genesisPersonId: document.ownerPersonId, remoteOwnerPersonId: document.ownerPersonId }) as WorkspaceWriteAuthorityEvidence
    if (authority.currentOwner.personId !== bundle.authority.currentOwner.personId ||
      authority.currentOwner.publicKey !== bundle.authority.currentOwner.publicKey) {
      throw new Error("Automation ownership history does not match its current owner")
    }
    const admission = importWorkspaceHistory({ workspaceId: captured.workspaceId, remote: captured.bytes,
      authorization: { ...bundle, authority }, receivedBasis: captured.receivedBasis, knownAuthority: null, now: Date.now() }, WasmStateCore as never)
    if (admission.pendingHashes.length || admission.quarantinedHashes.length || admission.admittedHashes.length !== admission.neededHashes.length) {
      throw new Error("Automation approval history is not fully authorized")
    }
    const issuer = issuerAtAdmittedEpoch(authority, captured.epoch)
    return { issuer, authority, admission }
  } finally { Automerge.free(document) }
}

/** Verify the owner control chain without rechecking the workspace change journal. */
export function verifyAutomationApprovalIssuer(input: {
  workspaceId: string; epoch: number; bytes: Uint8Array; authorization: unknown;
  identity: WorkspaceWriteAuthorityEvidence["currentOwner"]; deviceId: string
}) {
  const bundle = historicalBundle(input.authorization)
  const { authority } = bundle
  const identity = { ...input.identity, certificates: [...input.identity.certificates, ...authority.currentOwner.certificates] }
  const snapshot = { workspaceId: input.workspaceId, genesisOwner: authority.genesisOwner, genesisEpoch: authority.genesisEpoch,
    expectedCurrentOwner: authority.currentOwner, document: input.bytes,
    ownershipTransfers: authority.ownershipTransfers, successionClaims: authority.successionClaims,
    revocations: authority.revocations, deviceRevocations: authority.deviceRevocations, departures: authority.departures }
  const now = Date.now()
  const role: unknown = WasmStateCore.decideWorkspaceAccess({ snapshot, identity, deviceId: input.deviceId,
    departures: authority.departures, legacyAuthorityEvidence: [] }, now)
  if (role !== "owner") throw new Error("Only a currently authorized owner device can renew automation approval")
  if (input.epoch !== authority.currentEpoch) {
    const transfer = [...authority.ownershipTransfers, ...authority.successionClaims]
      .find(record => record.payload.epoch === authority.currentEpoch)
    if (!transfer) throw new Error("The current owner transfer frontier is missing")
    const document = Automerge.load<WorkspaceDocumentV2>(input.bytes)
    try {
      const hashes = Automerge.getChangesMetaSince(document, transfer.payload.workspaceHeads).map(change => change.hash)
      const tail = new Set(hashes)
      const records = (bundle.version === 1 ? bundle.records : bundle.pages.flat()) as Array<{
        signed: { payload: { hashes: string[] } }
      }>
      const evidence = records.filter(record => record.signed.payload.hashes.some(hash => tail.has(hash)))
      WasmStateCore.requireChangeAuthorizationCoverage(hashes, evidence)
      const admitted = WasmStateCore.admitWorkspaceChangeAuthorizations(evidence, snapshot, hashes, now) as Array<{ hash: string }>
      if (new Set(admitted.map(change => change.hash)).size !== tail.size) throw new Error("The owner transfer tail is not authorized")
    } finally { Automerge.free(document) }
  }
  return issuerAtAdmittedEpoch(authority, input.epoch)
}

function historicalBundle(value: unknown): IncomingAuthorizationBundle {
  if (!value || typeof value !== "object") throw new Error("Complete automation ownership history is required")
  const bundle = value as IncomingAuthorizationBundle
  const authority = bundle.authority
  if (!(bundle.version === 1 && Array.isArray(bundle.records) || bundle.version === 2 && Array.isArray(bundle.pages) && bundle.pages.every(Array.isArray)) ||
    !authority?.genesisOwner || !authority.currentOwner || !Number.isSafeInteger(authority.genesisEpoch) ||
    !Number.isSafeInteger(authority.currentEpoch) || ![authority.ownershipTransfers, authority.successionClaims,
      authority.revocations, authority.deviceRevocations, authority.departures].every(Array.isArray)) {
    throw new Error("Complete automation ownership history is required")
  }
  return bundle
}

/** Select only after native admission validates every ownership boundary and signature.
 * @public The headless replica opens the authority from its signed checkpoint.
 */
export function issuerAtAdmittedEpoch(authority: WorkspaceWriteAuthorityEvidence, epoch: number) {
  if (!Number.isSafeInteger(epoch) || epoch < authority.genesisEpoch || epoch > authority.currentEpoch) {
    throw new Error("Automation grant epoch is outside admitted ownership history")
  }
  const transitions = [...authority.ownershipTransfers, ...authority.successionClaims]
    .filter(record => record.payload.epoch <= epoch).sort((left, right) => left.payload.epoch - right.payload.epoch)
  const latest = transitions.at(-1)?.payload
  return latest ? { personId: latest.toOwnerPersonId, publicKey: latest.toOwnerPublicKey, certificates: latest.toOwnerCertificates }
    : authority.genesisOwner
}
