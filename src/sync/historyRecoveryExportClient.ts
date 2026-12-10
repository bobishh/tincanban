import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import type { PeerHistoryBaselineDescriptor } from "./workspaceSetHistory"
import type { RecoveryExportCall, RecoveryExportEvidence, RecoveryExportInput,
  RecoveryExportResult, RecoveryExportValue, RecoveryExportWorkerReply, RecoveryExportWorkerRequest } from "./historyRecoveryExportWorker"

type ExportReads = {
  ensureCurrent(): void
  evidence: AsyncIterable<RecoveryExportEvidence>
  download(sourceId: string, ciphertextId: string): Promise<EncryptedArchiveObject | undefined>
  readPeer(baselineId: string, objectId: string, binding: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
  readPeerBaseline(baselineId: string): Promise<PeerHistoryBaselineDescriptor | undefined>
  readPeerDocument(descriptor: PeerHistoryBaselineDescriptor): Promise<Uint8Array | undefined>
  missingAttachments(): string[]
  verifySource(): Promise<void>
}

/** Transport and source verification stay with the active identity while the worker assembles the file. */
export async function exportWorkspaceRecoveryInWorker(input: RecoveryExportInput, reads: ExportReads): Promise<RecoveryExportResult> {
  const worker = new Worker(new URL("./historyRecoveryExportWorker.ts", import.meta.url),
    { type: "module", name: "history-recovery-export" })
  const evidence = reads.evidence[Symbol.asyncIterator]()
  let closed = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  async function answer(call: RecoveryExportCall): Promise<RecoveryExportValue> {
    switch (call.kind) {
      case "current": reads.ensureCurrent(); return
      case "evidence": {
        const part = await evidence.next()
        return part.done ? undefined : part.value
      }
      case "download": return reads.download(call.sourceId, call.ciphertextId)
      case "peer": return reads.readPeer(call.baselineId, call.objectId, call.binding)
      case "peerBaseline": return reads.readPeerBaseline(call.baselineId)
      case "peerDocument": return reads.readPeerDocument(call.descriptor)
      case "missingAttachments": return reads.missingAttachments()
      case "finalize": await reads.verifySource(); return
    }
  }
  function send(message: RecoveryExportWorkerRequest, transfer: Transferable[] = []) {
    if (!closed) worker.postMessage(message, transfer)
  }
  async function reply(id: number, call: RecoveryExportCall) {
    try {
      const value = await answer(call)
      if (closed) return
      if (value instanceof Uint8Array) {
        const bytes = new Uint8Array(value)
        send({ kind: "bridge-reply", id, value: bytes }, [bytes.buffer])
      } else if (value && "kind" in value && value.kind === "binary-evidence") {
        const bytes = new Uint8Array(value.bytes)
        send({ kind: "bridge-reply", id, value: { ...value, bytes } }, [bytes.buffer])
      } else send({ kind: "bridge-reply", id, value })
    } catch (error) {
      send({ kind: "bridge-error", id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  try {
    return await new Promise<RecoveryExportResult>((resolve, reject) => {
      const resetDeadline = () => {
        clearTimeout(timeout)
        timeout = setTimeout(() => reject(new Error("Recovery export worker timed out")), 300_000)
      }
      worker.onmessage = ({ data }: MessageEvent<RecoveryExportWorkerReply>) => {
        if (data.kind === "complete") resolve(data.result)
        else if (data.kind === "error") reject(new Error(data.error))
        else { resetDeadline(); void reply(data.id, data.call).catch(reject) }
      }
      worker.onerror = event => { event.preventDefault(); reject(new Error(event.message || "Recovery export worker stopped")) }
      worker.onmessageerror = () => reject(new Error("Recovery export worker response could not be decoded"))
      const seed = new Uint8Array(input.seed)
      resetDeadline()
      try {
        send({ kind: "export-workspace-recovery", input: { ...input, seed } }, [seed.buffer])
      } finally {
        if (seed.byteLength) seed.fill(0)
      }
    })
  } finally {
    closed = true
    clearTimeout(timeout)
    worker.terminate()
    void evidence.return?.().catch(() => undefined)
  }
}
