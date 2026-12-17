import { expect, it } from "vitest"
import { nextKeeperRevocationEpoch } from "./keeperGrantEpoch"

it("combines the saved grant generation with the service revocation floor", () => {
  expect(nextKeeperRevocationEpoch(5, 9)).toBe(10)
  expect(nextKeeperRevocationEpoch(11, 9)).toBe(11)
  expect(() => nextKeeperRevocationEpoch(0, 4)).toThrow("Keeper grant epoch floor is invalid.")
  expect(() => nextKeeperRevocationEpoch(2, Number.MAX_SAFE_INTEGER)).toThrow("Keeper grant epoch floor is invalid.")
  expect(() => nextKeeperRevocationEpoch(2, Number.MAX_SAFE_INTEGER + 1)).toThrow("Keeper grant epoch floor is invalid.")
})
