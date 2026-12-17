import { expect, it, vi } from "vitest"
import { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"
import * as journal from "../../storageJournal"
import type { LocalProfile } from "../../domain/identity"
import { defaultStorage } from "../../storage"
import { admittedWorkspaceDevices } from "./workspaceOwnerRevocation"

vi.mock(import("./workspacePeerAuthorityFence"), async original => ({ ...await original(), assertPeerAuthorityCurrent: vi.fn(async () => {}) }))

it("Given an admitted member's signed second device, when the owner lists offline devices, then include only same-scope bindings and fence stale reads", async () => {
  const revision = vi.spyOn(defaultStorage, "readWorkspaceRevision").mockResolvedValue("revision-1")
  const profile = { identity: { personId: "owner", publicKey: "owner-key" } } as LocalProfile
  const proof = (workspaceId: string, personId: string, recipientDeviceId: string) => ({
    identity: { personId }, approval: { payload: { workspaceId, personId, recipientDeviceId, accessEpoch: 2 } },
  })
  vi.spyOn(journal, "readWorkspaceRevisionRecord").mockResolvedValue({
    revision: "revision-1", workspaceEngine: { configuration: "{}", bytes: "checkpoint" },
  } as never)
  vi.spyOn(BrowserWorkspaceRuntime.prototype, "invitationMembers").mockResolvedValue([{ person: "member", device: "donor", grant: { payload: { accessEpoch: 2 } } }] as never)
  vi.spyOn(BrowserWorkspaceRuntime.prototype, "currentAuthority").mockResolvedValue({ currentOwner: profile.identity } as never)
  vi.spyOn(BrowserWorkspaceRuntime.prototype, "samePersonMemberProofs").mockResolvedValue([
    proof("board", "member", "second"), proof("foreign", "member", "other"), proof("board", "foreign", "third"),
  ] as never)
  try {
    expect(await admittedWorkspaceDevices("board", "member", profile, () => {})).toEqual([
      { person: "member", device: "donor" }, { person: "member", device: "second" },
    ])
    revision.mockResolvedValueOnce("revision-2")
    await expect(admittedWorkspaceDevices("board", "member", profile, () => {})).rejects.toThrow(/changed/i)
  } finally { vi.restoreAllMocks() }
})
