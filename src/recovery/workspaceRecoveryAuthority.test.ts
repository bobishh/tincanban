import { expect, it } from "vitest"
import { selectRecoveryAuthority } from "./workspaceRecoveryAuthority"

it("Given older current and newer backup authority, when signed controls extend the same genesis, then retain every current control", () => {
  const owner = { personId: "owner", publicKey: "key", certificates: [] }
  const authority = { genesisOwner: owner, currentOwner: owner, genesisEpoch: 1, currentEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
  const incoming = { ...authority, revocations: [{ signed: "new" }] }
  expect(selectRecoveryAuthority(authority, incoming)).toEqual(incoming)
  expect(selectRecoveryAuthority(incoming, authority)).toEqual(incoming)
  expect(() => selectRecoveryAuthority({ ...authority, revocations: [{ signed: "other" }] }, incoming)).toThrow(/conflict/i)
})
