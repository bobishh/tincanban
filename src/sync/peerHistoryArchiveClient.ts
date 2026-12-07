import type { HistoryArchiveRequest, HistoryArchiveResult, HistoryCheckpointRequest, HistoryCheckpointResult,
  HistoryPressureRequest, HistoryPressureResult, HistoryWorkerRequest, HistoryWorkerResponse } from "./peerHistoryArchiveWorkerContract"

export async function buildPeerHistoryArchive(request: HistoryArchiveRequest): Promise<HistoryArchiveResult> {
  const result = await runHistoryWorker({ ...request, kind: "archive" })
  if (typeof result === "string") throw new Error("History archive worker returned an unexpected result")
  return result
}

export async function verifyHistoryCheckpoint(request: HistoryCheckpointRequest): Promise<HistoryCheckpointResult> {
  if (typeof window === "undefined") {
    const { checkStoredHistoryCheckpoint } = await import("./historyCheckpointVerification")
    return checkStoredHistoryCheckpoint(request)
  }
  const result = await runHistoryWorker({ ...request, kind: "checkpoint" })
  if (result === "covered" || result === "incomplete" || result === "mismatch") return result
  throw new Error("History checkpoint worker returned an unexpected result")
}

export async function inspectHistoryPressure(request: HistoryPressureRequest): Promise<HistoryPressureResult> {
  if (typeof window === "undefined") {
    const { checkStoredHistoryPressure } = await import("./historyCheckpointVerification")
    return checkStoredHistoryPressure(request)
  }
  const result = await runHistoryWorker({ ...request, kind: "pressure" })
  if (result === "above-limit" || result === "below-limit" || result === "stale") return result
  throw new Error("History pressure worker returned an unexpected result")
}

async function runHistoryWorker(request: HistoryWorkerRequest) {
  const worker = new Worker(new URL("./peerHistoryArchiveWorker.ts", import.meta.url),
    { type: "module", name: "peer-history-archive" })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<HistoryArchiveResult | HistoryCheckpointResult | HistoryPressureResult>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("History worker timed out")), request.kind === "archive" ? 300_000 : 60_000)
      worker.onmessage = ({ data }: MessageEvent<HistoryWorkerResponse>) => {
        if ("error" in data) reject(new Error(data.error))
        else resolve(data.result)
      }
      worker.onerror = event => {
        event.preventDefault()
        reject(new Error(event.message || "History worker could not start"))
      }
      worker.onmessageerror = () => reject(new Error("History worker result could not be decoded"))
      worker.postMessage(request)
    })
  } finally {
    clearTimeout(deadline)
    worker.terminate()
  }
}
