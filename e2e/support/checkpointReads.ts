import type { Page } from "@playwright/test"

type Reads = { fullRows: number; editor: number; replays: string[] }
type InstrumentedWindow = Window & { checkpointReads: Reads }

/** Measure requests crossing the window boundary, including the first cold open. */
export async function traceCheckpointReads(page: Page) {
  await page.addInitScript(() => {
    const reads: Reads = { fullRows: 0, editor: 0, replays: [] }
    Object.assign(window, { checkpointReads: reads })
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function(query) {
      if (this.name === "revisions" && this.transaction.db.name === "tincanban-workspace-state") reads.fullRows++
      return get.call(this, query)
    }
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function(message, ...args) {
      const request = message?.request
      if (request?.kind === "stored-editor-snapshot") reads.editor++
      if (request?.kind === "workspace-recovery-admission") reads.replays.push(request.kind)
      if (request?.kind === "workspace-engine") {
        const action = JSON.parse(request.action)
        if (action.type === "recoverEditor" || action.event?.type === "authority") reads.replays.push(action.event?.type ?? action.type)
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
}

export function checkpointReads(page: Page) {
  return page.evaluate(() => (window as InstrumentedWindow).checkpointReads)
}
