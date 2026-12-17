/** Preserve local history and advance beyond Rusty's authenticated tombstone fence. */
function nextKeeperGrantEpoch(localNextEpoch: number, serviceFloor: number): number {
  if (!Number.isSafeInteger(localNextEpoch) || localNextEpoch < 1
    || !Number.isSafeInteger(serviceFloor) || serviceFloor < 0 || serviceFloor >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Keeper grant epoch floor is invalid.")
  }
  return Math.max(localNextEpoch, serviceFloor + 1)
}

export function nextKeeperRevocationEpoch(localNextEpoch: number, serviceFloor?: number): number {
  if (serviceFloor !== undefined) return nextKeeperGrantEpoch(localNextEpoch, serviceFloor)
  if (!Number.isSafeInteger(localNextEpoch) || localNextEpoch < 1) throw new Error("Keeper revocation epoch is invalid.")
  return localNextEpoch
}
