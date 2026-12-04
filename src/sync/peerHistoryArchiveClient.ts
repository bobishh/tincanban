import type { HistoryArchiveRequest, HistoryArchiveResponse, HistoryArchiveResult } from "./peerHistoryArchiveWorkerContract"

export async function buildPeerHistoryArchive(request: HistoryArchiveRequest): Promise<HistoryArchiveResult> {
  const worker = new Worker(new URL("./peerHistoryArchiveWorker.ts", import.meta.url),
    { type: "module", name: "peer-history-archive" })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<HistoryArchiveResult>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("History archive worker timed out")), 300_000)
      worker.onmessage = ({ data }: MessageEvent<HistoryArchiveResponse>) => {
        if ("error" in data) reject(new Error(data.error))
        else resolve(data.result)
      }
      worker.onerror = event => {
        event.preventDefault()
        reject(new Error(event.message || "History archive worker could not start"))
      }
      worker.onmessageerror = () => reject(new Error("History archive worker result could not be decoded"))
      worker.postMessage(request)
    })
  } finally {
    clearTimeout(deadline)
    worker.terminate()
  }
}
