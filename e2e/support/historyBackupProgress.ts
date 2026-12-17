import type { Page, TestInfo } from "@playwright/test"

/** Observe worker operations without retaining credentials or checkpoint content. */
export async function captureHistoryBackupProgress(page: Page, info: TestInfo): Promise<() => Promise<void>> {
  const samples: Array<{ elapsedMs: number; phase: string }> = []
  await page.exposeFunction("__captureHistoryBackupProgress", (sample: typeof samples[number]) => {
    samples.push(sample)
    if (samples.length > 32) samples.shift()
  })
  await page.addInitScript(() => {
    const target = globalThis as typeof globalThis & {
      __captureHistoryBackupProgress(sample: { elapsedMs: number; phase: string }): Promise<void>
    }
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = (message as { request?: { kind?: string; action?: string } })?.request
      const phase = request?.kind === "workspace-engine" && request.action
        ? JSON.parse(request.action).type : request?.kind
      if (phase) void target.__captureHistoryBackupProgress({ phase, elapsedMs: Math.round(performance.now()) }).catch(() => {})
      Reflect.apply(post, this, [message, ...args])
    }
  })
  return () => info.attach("private-backup-progress", { body: JSON.stringify(samples), contentType: "application/json" })
}
