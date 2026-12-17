import type { KeeperIntegrationReference } from "../../domain/model"

export function selectKeeperReference(
  references: Record<string, KeeperIntegrationReference>,
  servicePersonId: string,
  options: { allowRemovalRetry?: boolean } = {},
): KeeperIntegrationReference | undefined {
  const matching = Object.values(references).filter(item => item.servicePersonId === servicePersonId)
  const live = matching.filter(item => item.state !== "removed")
  if (live.length > 1) {
    throw new Error("Multiple saved Rusty integrations need review before changing access.")
  }
  if (live.length === 1) return live[0]
  if (!options.allowRemovalRetry) return undefined
  const pending = matching.filter(item => item.pendingRemoval)
  if (pending.length > 1) throw new Error("Multiple Rusty removals need review before retrying cleanup.")
  if (pending.length === 1) return pending[0]
  if (matching.length === 1) return matching[0]
  if (matching.length > 1) throw new Error("Multiple removed Rusty integrations need review before retrying cleanup.")
  return undefined
}
