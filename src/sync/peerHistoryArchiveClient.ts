import type { HistoryArchiveRequest, HistoryArchiveResult, HistoryCheckpointRequest, HistoryCheckpointResult,
  HistoryWorkerRequest, HistoryWorkerResponse } from "./peerHistoryArchiveWorkerContract"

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
  if (typeof result !== "string") throw new Error("History checkpoint worker returned an unexpected result")
  return result
}

async function runHistoryWorker(request: HistoryWorkerRequest) {
  const worker = new Worker(new URL("./peerHistoryArchiveWorker.ts", import.meta.url),
    { type: "module", name: "peer-history-archive" })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<HistoryArchiveResult | HistoryCheckpointResult>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("History worker timed out")), request.kind === "checkpoint" ? 60_000 : 300_000)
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
