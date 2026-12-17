import type { WorkspaceWriteAuthorityEvidence } from "./workspaceAdmission"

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
