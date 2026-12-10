import type { WorkspaceMemberBundle } from "./meshRecords"
import type { WorkspacePeerRecord } from "./peerStore"

function advertisedUserAgent(peer: WorkspacePeerRecord): string {
  const advertisement = peer.advertisement as WorkspaceMemberBundle | undefined
  const userAgent = advertisement?.advertisement?.payload?.userAgent
  return typeof userAgent === "string" ? userAgent : ""
}

export function isNativeKeeperRoute(peer: WorkspacePeerRecord): boolean {
  return /^mesh-(?:keeper|lighthouse)\//i.test(advertisedUserAgent(peer))
}

export function isWorkspaceKeeperRoute(peer: WorkspacePeerRecord): boolean {
  return /^mesh-keeper\//i.test(advertisedUserAgent(peer))
}
