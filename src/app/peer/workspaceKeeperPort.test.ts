import { expect, it } from "vitest"
import { keeperGrantForGeneration } from "./workspaceKeeperGrant"

it("Given SDK-admitted keeper generations, when an old withdrawal retries, then reject a newer grant without revoking it", () => {
  const member = (epoch: number) => ({ person: "keeper", device: `device-${epoch}`,
    grant: { payload: { personId: "keeper", workspaceId: "board", accessEpoch: epoch, role: "editor" } } }) as never
  expect(() => keeperGrantForGeneration([member(2), member(3)], "board", "keeper", 2)).toThrow(/newer/i)
  expect(keeperGrantForGeneration([member(2)], "board", "keeper", 2).payload.accessEpoch).toBe(2)
})
