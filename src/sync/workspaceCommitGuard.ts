type CommitGuardReply = { activeHeads: string[] | null } | { error: string }
type CommitGuardRequest = { writing: boolean; purpose?: "workspace-changes" }

export async function withWorkspaceCommitGuard<T>(guard: (writing: boolean, purpose?: CommitGuardRequest["purpose"]) => Promise<string[] | null>,
  run: (port: MessagePort) => Promise<T>): Promise<T> {
  const { port1, port2 } = new MessageChannel()
  let denied: { cause: unknown } | undefined
  port1.onmessage = ({ data }: MessageEvent<CommitGuardRequest>) => {
    void guard(data.writing, data.purpose).then(activeHeads => {
      port1.postMessage({ activeHeads } satisfies CommitGuardReply)
    }, cause => {
      denied = { cause }
      port1.postMessage({ error: "Workspace commit cancelled by the window" } satisfies CommitGuardReply)
    }).catch(() => undefined)
  }
  try { return await run(port2) }
  catch (error) { throw denied ? denied.cause : error }
  finally { port1.close(); port2.close() }
}

export function requestWorkspaceCommitGuard(port: MessagePort, writing: boolean, purpose?: CommitGuardRequest["purpose"]) {
  return new Promise<string[] | null>((resolve, reject) => {
    port.onmessage = ({ data }: MessageEvent<CommitGuardReply>) => {
      if ("error" in data) reject(new Error(data.error))
      else resolve(data.activeHeads)
    }
    port.onmessageerror = () => reject(new Error("Workspace commit guard reply could not be decoded"))
    port.postMessage({ writing, purpose } satisfies CommitGuardRequest)
  })
}
