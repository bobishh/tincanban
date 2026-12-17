import { captureArchiveBytesReference, captureArchiveTreeContext,
  type ArchiveBytesReference, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { captureArchiveLocatorRoot,
  type ArchiveLocatorRoot } from "@meta-uber/mesh-replication/history-archive-locators"
import { captureArchiveCoverageChild } from "@meta-uber/mesh-replication/history-archive-coverage"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"

const MAX_SIGNED_BASELINE_BYTES = 256 * 1024
const MAX_BASELINE_DOCUMENT_BYTES = 256 * 1024 * 1024

/** Opaque snapshot routing. The compact document remains encrypted in a separate archive tree. */
export type WireHistoryBaseline = {
  version: 1
  signedJson: string
  basis: { context: ArchiveTreeContext; reference: ArchiveBytesReference; locatorRoot: ArchiveLocatorRoot; coverage: unknown }
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key)))
}

/** Validate routing before reads; Native still authenticates every reconstructed byte and binding. */
export function parseWireHistoryBaseline(value: unknown): WireHistoryBaseline {
  const captured = structuredClone(value)
  if (!exactRecord(captured, ["version", "signedJson", "basis"]) || captured.version !== 1 ||
      typeof captured.signedJson !== "string" || !captured.signedJson ||
      !exactRecord(captured.basis, ["context", "reference", "locatorRoot", "coverage"])) {
    throw new Error("History baseline snapshot requires an update")
  }
  const basis = captured.basis
  const context = captureArchiveTreeContext(basis.context as ArchiveTreeContext)
  const locatorRoot = captureArchiveLocatorRoot(basis.locatorRoot)
  if (context.indexId !== "basis-document" || locatorRoot.context.workspaceId !== context.workspaceId ||
      locatorRoot.context.historyEpoch !== context.historyEpoch) throw new Error("History baseline basis routing is invalid")
  const reference = captureArchiveBytesReference(basis.reference as ArchiveBytesReference)
  const coverage = captureArchiveCoverageChild(basis.coverage)
  if (coverage.payload.kind !== "blind-archive-coverage-aggregate-receipt") {
    throw new Error("Compact history basis requires a complete Rusty coverage receipt")
  }
  if (reference.partCount > 1_048_576 || reference.byteLength > MAX_BASELINE_DOCUMENT_BYTES) {
    throw new Error("History baseline compact document exceeds its receive bound")
  }
  const signedJson = decodeBlindBytes(captured.signedJson)
  if (signedJson.length > MAX_SIGNED_BASELINE_BYTES) throw new Error("History baseline signature exceeds size limit")
  return { version: 1, signedJson: captured.signedJson,
    basis: { context, reference, locatorRoot, coverage } }
}
