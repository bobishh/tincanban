import { canonicalizeJson } from "../domain/identity"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica/workspaceAdmission"

/** Select a monotonic signed control set; divergent controls require reconciliation. */
export function selectRecoveryAuthority(current: WorkspaceWriteAuthorityEvidence | null,
  incoming: WorkspaceWriteAuthorityEvidence): WorkspaceWriteAuthorityEvidence {
  if (!current) return structuredClone(incoming)
  if (current.genesisOwner.personId !== incoming.genesisOwner.personId || current.genesisOwner.publicKey !== incoming.genesisOwner.publicKey ||
      current.genesisEpoch !== incoming.genesisEpoch) throw new Error("Recovery authority conflicts with current genesis")
  const extendsAuthority = (later: WorkspaceWriteAuthorityEvidence, earlier: WorkspaceWriteAuthorityEvidence) => {
    if (later.currentEpoch < earlier.currentEpoch || later.currentEpoch === earlier.currentEpoch &&
      (later.currentOwner.personId !== earlier.currentOwner.personId || later.currentOwner.publicKey !== earlier.currentOwner.publicKey)) return false
    return (["ownershipTransfers", "successionClaims", "revocations", "deviceRevocations", "departures"] as const).every(key => {
      const available = new Set(later[key].map(canonicalizeJson))
      return earlier[key].every(record => available.has(canonicalizeJson(record)))
    })
  }
  if (extendsAuthority(incoming, current)) return structuredClone(incoming)
  if (extendsAuthority(current, incoming)) return structuredClone(current)
  throw new Error("Recovery authority conflicts with current signed controls")
}
