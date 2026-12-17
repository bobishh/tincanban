import { expect, it, vi } from "vitest"

const ports = vi.hoisted(() => ({ evaluate: vi.fn(), authority: vi.fn() }))
vi.mock("./changeAuthorization", () => ({ localWorkspaceAdmissionAuthority: ports.authority }))
vi.mock("./workspaceEnginePolicy", () => ({ evaluateWorkspaceCheckpoint: ports.evaluate, workspaceEngineIdentityConfiguration: () => ({ localPerson: "owner", localDevice: "device", localAccessEpoch: 1 }) }))

import { advanceWorkspaceEngine } from "./workspaceEngineJournal"

it("Given checkpoint authority is stale, when committing a command, then reject without evaluating or replacing the checkpoint", async () => {
  ports.authority.mockResolvedValue({ fingerprint: "new", authority: { currentOwner: { personId: "owner" }, currentEpoch: 1 } })
  const checkpoint = { bytes: "saved", configuration: JSON.stringify({ localPerson: "owner", localDevice: "device", localAccessEpoch: 1 }), authorityFingerprint: "old" }
  const transaction = { readEngineRevision: async () => ({ workspaceEngine: checkpoint }) }
  await expect(advanceWorkspaceEngine(transaction as never, { id: "board", ownerPersonId: "owner" } as never,
    { identity: { personId: "owner" }, certificate: { payload: { deviceId: "device" } } } as never,
    new Uint8Array([1]), [{}] as never)).rejects.toThrow("Workspace authority changed")
  expect(ports.evaluate).not.toHaveBeenCalled()
})
