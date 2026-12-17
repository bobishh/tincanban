import type { Page } from "./coverage"

type Receipt = { nonce: string; changeHashes: string[] }

/** Inspect the exact encrypted upload acknowledged by Rusty, before the engine removes it. */
export async function observeMirrorReceipts(page: Page, scopeId: string) {
  await page.evaluate(async scope => {
    const { evaluateWorkspaceInWorker } = await import("/src/runtime/workspaceEngineWorkerClient.ts")
    const uploads = new Map<string, { nonce: string }>()
    const receipts: Promise<Receipt>[] = []
    Object.defineProperty(window, "readMirrorReceipts", { value: () => Promise.all(receipts) })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const { id, request } = message as { id: number; request?: { kind: string; config: string; action: string; checkpoint: string; now: number } }
      if (request?.kind === "workspace-engine" && JSON.parse(request.config).mirror?.scopeId === scope) {
        const event = JSON.parse(request.action).event as { type: string; id: string } | undefined
        if (event?.type === "tickMirror" || event?.type === "mirrorStored") {
          const receive = (reply: MessageEvent<{ id: number; result?: string }>) => {
            if (reply.data.id !== id) return
            this.removeEventListener("message", receive)
            if (!reply.data.result) return
            const result = JSON.parse(reply.data.result)
            if (result.rejection) return
            if (event.type === "tickMirror") {
              for (const effect of result.effects) if (effect.type === "putObject") uploads.set(effect.id, effect.object)
            } else {
              const object = uploads.get(event.id)
              if (!object) return
              uploads.delete(event.id)
              const action = JSON.stringify({ type: "inspectMirrorObject", id: event.id, object })
              receipts.push(evaluateWorkspaceInWorker(request.config, "null", request.checkpoint, action, request.now)
                .then(raw => ({ nonce: object.nonce, changeHashes: JSON.parse(raw).mirrorHashes })))
            }
          }
          this.addEventListener("message", receive)
        }
      }
      return Reflect.apply(post, this, [message, ...args])
    }
  }, scopeId)
  return () => page.evaluate(() => (window as Window & { readMirrorReceipts(): Promise<Receipt[]> }).readMirrorReceipts())
}
