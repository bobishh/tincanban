import { expect, type Page } from "@playwright/test"

type WorkerGateWindow = Window & {
  __workspaceWorkerGate?: { release(): void; fail(message: string): void }
}

export async function holdWorkspaceWorkerRequest(page: Page, kind: "workspace-genesis" | "stored-workspace-command") {
  await page.evaluate(kind => {
    const target = window as WorkerGateWindow
    const send = Worker.prototype.postMessage
    delete target.__workspaceWorkerGate
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind !== kind) {
        Reflect.apply(send, this, [message, ...args])
        return
      }
      Worker.prototype.postMessage = send
      target.__workspaceWorkerGate = {
        release: () => { Reflect.apply(send, this, [message, ...args]) },
        fail: error => { this.dispatchEvent(new ErrorEvent("error", { message: error })) },
      }
    }
  }, kind)
  return {
    wait: () => expect.poll(() => page.evaluate(() => Boolean((window as WorkerGateWindow).__workspaceWorkerGate))).toBe(true),
    release: () => page.evaluate(() => (window as WorkerGateWindow).__workspaceWorkerGate!.release()),
    fail: (message: string) => page.evaluate(error => (window as WorkerGateWindow).__workspaceWorkerGate!.fail(error), message),
  }
}
