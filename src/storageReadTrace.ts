/** Optional read observation; storage remains independent of telemetry. */
export type StorageReadTrace = <T>(stage: string, read: () => T | Promise<T>, detail?: Record<string, unknown>) => T | Promise<T>
