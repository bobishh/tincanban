import { RustyBlobReader, rustyBlobChunkObjects, type BlobDescriptor } from "@meta-uber/mesh-blob"
import type { BlobByteSource } from "@meta-uber/mesh-blob/stream"
import { decodeBlindBytes, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { replicaContentKeyEntries } from "./replicaContentKeys"

export async function readRustyWorkspaceBlob(config: BlindReplicaConfig, descriptor: BlobDescriptor,
  fetcher: RustyFetch, guard: () => Promise<void>, consume: (source: BlobByteSource) => Promise<void>): Promise<boolean> {
  const { getObject } = rustyBlobChunkObjects(config, fetcher)
  const read = async (id: string) => {
    await guard()
    const bytes = await getObject(id)
    await guard()
    return bytes
  }
  for (const [, key] of replicaContentKeyEntries(config)) {
    const reader = new RustyBlobReader(decodeBlindBytes(key), read)
    try {
      await consume(await reader.readRange(descriptor, 0, descriptor.size))
      await guard()
      return true
    } catch (error) {
      await guard()
      if (!(error && typeof error === "object" && "status" in error && error.status === 404)) throw error
    }
  }
  return false
}
