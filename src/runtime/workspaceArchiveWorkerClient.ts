import { runEngineJob } from "./workspaceEngineWorkerClient"
import type { ArchiveRetention, HistoryArchiveJob, HistoryArchiveResult, HistoryRecoveryExportJob, HistoryRecoveryExportResult,
  HistoryRecoveryPortRequest } from "../recovery/peerHistoryArchiveOperation"
import type { HistoryRecoveryArchiveSource, HistoryRecoveryExportPorts } from "../recovery/historyRecoveryArchive"

type EngineResult = Awaited<ReturnType<typeof runEngineJob>>
type RecoveryExportInput = Omit<HistoryRecoveryExportPorts, "write"> & { workspaceId: string; sources: HistoryRecoveryArchiveSource[];
  write?: HistoryRecoveryExportPorts["write"]; file?: HistoryRecoveryExportJob["file"] }

export async function runHistoryArchiveInWorker(job: HistoryArchiveJob, ensureCurrent: () => void): Promise<HistoryArchiveResult> {
  ensureCurrent()
  if (typeof window === "undefined") {
    const result = await (await import("../recovery/peerHistoryArchiveOperation")).executeHistoryArchiveJob(job, ensureCurrent)
    ensureCurrent()
    return result
  }
  if (typeof Worker === "undefined") throw new Error("Workspace archive requires a worker")
  const result = await runEngineJob({ kind: "history-archive", job })
  ensureCurrent()
  if (typeof result === "string" || !("proposal" in result)) throw new Error("Workspace archive worker returned an unexpected result")
  return result
}

/** Stream guarded recovery originals through the existing archive worker, one message at a time. */
export async function runHistoryRecoveryExportInWorker(input: RecoveryExportInput): Promise<HistoryRecoveryExportResult> {
  if (!input.file && !input.write) throw new Error("Recovery export destination is unavailable")
  const { port1, port2 } = new MessageChannel()
  const iterator = input.evidence?.[Symbol.asyncIterator]()
  let failure: unknown
  port1.onmessage = ({ data }: MessageEvent<HistoryRecoveryPortRequest & { requestId: number }>) => {
    void (async () => {
      switch (data.kind) {
        case "guard": return input.ensureCurrent()
        case "next": return iterator ? iterator.next() : { done: true, value: undefined }
        case "coverage": return { attachments: input.unavailableAttachments?.() ?? [], peers: input.unavailablePeerObjects?.() ?? [] }
        case "write": if (!input.write) throw new Error("Recovery export sink is unavailable"); return input.write(data.record)
        case "download": return input.download(data.source, data.id)
      }
    })().then(value => {
      try { port1.postMessage({ requestId: data.requestId, value }) }
      catch (error) {
        failure = error
        port1.postMessage({ requestId: data.requestId, error: "Recovery export response could not be cloned" })
      }
    }, error => {
      failure = error
      port1.postMessage({ requestId: data.requestId, error: "Recovery export source failed" })
    }).catch(() => undefined)
  }
  const file = input.file && { ...input.file, seed: input.file.seed.slice() }
  const job = { workspaceId: input.workspaceId, sources: input.sources, port: port2, file }
  try {
    let result: EngineResult
    if (typeof window === "undefined") {
      const { executeHistoryRecoveryExport } = await import("../recovery/peerHistoryArchiveOperation")
      result = await executeHistoryRecoveryExport(job)
    } else {
      if (typeof Worker === "undefined") throw new Error("Workspace recovery export requires a worker")
      result = await runEngineJob({ kind: "history-recovery-export", job }, [port2])
    }
    if (typeof result === "string" || !("manifest" in result)) throw new Error("Recovery export worker returned an unexpected result")
    return result
  } catch (error) { throw failure ?? error }
  finally {
    file?.seed.fill(0)
    port1.close(); port2.close()
    await iterator?.return?.().catch(() => undefined)
  }
}

export async function retainArchiveInWorker(job: ArchiveRetention, ensureCurrent: () => void) {
  ensureCurrent()
  let result: EngineResult
  if (typeof window === "undefined") {
    const { retainArchive } = await import("../recovery/peerHistoryArchiveOperation")
    result = await retainArchive(job, ensureCurrent)
  } else {
    if (typeof Worker === "undefined") throw new Error("Workspace archive retention requires a worker")
    result = await runEngineJob({ kind: "retain-archive", job })
  }
  ensureCurrent()
  if (typeof result === "string" || !("verified" in result)) throw new Error("Workspace archive retention failed")
  return result.verified
}
