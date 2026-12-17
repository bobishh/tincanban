import type { WorkspaceGrant } from "@meta-uber/mesh-workspace"
import { canonicalizeJson } from "../../domain/identity"

type Member = { person: string; device: string; grant: WorkspaceGrant }

export function keeperGrantForGeneration(members: Member[], workspaceId: string, personId: string, expected?: number): WorkspaceGrant {
  const matching = members.filter(member => member.person === personId && member.grant.payload.workspaceId === workspaceId && member.grant.payload.personId === personId)
  if (!matching.length) throw new Error("Verified keeper grant is unavailable")
  const latest = Math.max(...matching.map(member => member.grant.payload.accessEpoch ?? 1))
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1 || latest !== expected)) {
    throw new Error(latest > expected ? "A newer keeper grant exists" : "Keeper grant generation changed")
  }
  const grants = matching.filter(member => (member.grant.payload.accessEpoch ?? 1) === latest).map(member => member.grant)
  if (new Set(grants.map(canonicalizeJson)).size !== 1) throw new Error("Keeper grant generation is ambiguous")
  if (grants[0]?.payload.role !== "editor") throw new Error("Keeper grant does not permit workspace writes")
  return grants[0]!
}

export function admittedKeeperMembers(grants: WorkspaceGrant[]): Member[] {
  return grants.map(grant => ({ person: grant.payload.personId, device: "", grant }))
}
