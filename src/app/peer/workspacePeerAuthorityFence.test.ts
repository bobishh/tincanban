import { expect, it, vi } from "vitest"
import { readPeerDeliveryAuthority, assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"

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

const admission = { revision: "r1", ownerPersonId: "owner", authorityFingerprint: "signed", admissionKey: "scope",
  heads: ["head"], reviewEmpty: true }

it("Given a signed incoming profile, when only delivery advances the checkpoint, then let the SDK verify the packet", async () => {
  const readAdmission = vi.fn().mockResolvedValueOnce(admission).mockResolvedValueOnce({ ...admission, revision: "r2" })
  const readAuthority = vi.fn().mockResolvedValue({ fingerprint: "signed" })
  const key = await readPeerDeliveryAuthority("board", { readAdmission, readAuthority })
  expect(key).toBeTruthy()
  expect(readAdmission).toHaveBeenCalledTimes(2)
  expect(readAuthority).toHaveBeenCalledOnce()
  readAdmission.mockResolvedValue({ ...admission, revision: "r3" })
  await expect(readPeerDeliveryAuthority("board", { readAdmission, readAuthority })).resolves.toBe(key)
  readAuthority.mockResolvedValueOnce({ fingerprint: "revoked" })
  await expect(readPeerDeliveryAuthority("board", { readAdmission, readAuthority })).rejects.toThrow(/changed/i)
})

it.each([undefined, { authorityFingerprint: "same-owner-new-grant" }, { ownerPersonId: "new-owner" },
  { admissionKey: "other-device" }, { reviewEmpty: false }, { heads: ["new-head"] }])(
  "Given incoming metadata, when admission changes or becomes pending (%j), then block delivery", async change => {
    const next = change && { ...admission, revision: "r2", ...change }
    const readAdmission = vi.fn().mockResolvedValueOnce(admission).mockResolvedValueOnce(next)
    const readAuthority = vi.fn().mockResolvedValue({ fingerprint: "signed" })
    await expect(readPeerDeliveryAuthority("board", { readAdmission, readAuthority })).rejects.toThrow(/changed/i)
  })
