import { expect, it, vi } from "vitest"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"

it("Given authority from the checkpoint revision, when it changes or access is revoked, then block peer delivery", async () => {
  const readAdmission = vi.fn().mockResolvedValue({ revision: "r1", ownerPersonId: "owner", authorityFingerprint: "signed" })
  const readRevision = vi.fn().mockResolvedValue("r1")
  const readAuthority = vi.fn().mockResolvedValue({ fingerprint: "signed" })
  const ports = { readAdmission, readRevision, readAuthority }
  await expect(assertPeerAuthorityCurrent("board", ports)).resolves.toBeUndefined()
  readAuthority.mockResolvedValueOnce({ fingerprint: "revoked" })
  await expect(assertPeerAuthorityCurrent("board", ports)).rejects.toThrow(/changed/i)
  readRevision.mockResolvedValueOnce("r2")
  await expect(assertPeerAuthorityCurrent("board", ports)).rejects.toThrow(/changed/i)
})
