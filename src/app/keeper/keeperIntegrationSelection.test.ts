import { describe, expect, it } from "vitest"
import type { KeeperIntegrationReference } from "../../domain/model"
import { selectKeeperReference } from "./keeperIntegrationSelection"

function reference(integrationId: string, revision: number, state: KeeperIntegrationReference["state"]): KeeperIntegrationReference {
  return { integrationId, serviceOrigin: "https://rusty.example", servicePersonId: "rusty-person",
    serviceDeviceId: "rusty-device", servicePublicKey: "key", serviceCertificates: [], workspaceIds: [],
    futureBoards: false, revision, state, verifiedAt: "2026-10-08T00:00:00.000Z" }
}

describe("keeper integration selection", () => {
  it("ignores removed references only when one live target exists and rejects ambiguity", () => {
    const values = { old: reference("old", 99, "removed"), current: reference("current", 1, "active") }
    expect(selectKeeperReference(values, "rusty-person")?.integrationId).toBe("current")
    expect(() => selectKeeperReference({ ...values, second: reference("second", 2, "active") }, "rusty-person"))
      .toThrow("Multiple saved Rusty integrations need review")
    expect(selectKeeperReference({ old: values.old }, "rusty-person")).toBeUndefined()
    expect(selectKeeperReference({ old: { ...values.old, pendingRemoval: {
      operationId: "remove", expectedRevision: 99, scopes: [{ workspaceId: "board", expectedGrantEpoch: 1 }],
    } } }, "rusty-person", { allowRemovalRetry: true })?.integrationId).toBe("old")
  })
})
