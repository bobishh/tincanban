import { browserRelayUrls } from "../browserRelaySettings"
import { captureIdentityProfile, isCurrentIdentityProfile } from "../domain/identity"
import type { IdentityEnrollmentOptions } from "./identityPortalEnrollmentSession"
import type { IdentityEnrollmentWorkerReply, IdentityEnrollmentWorkerRequest } from "./identityPortalEnrollmentWorker"

export type { IdentityEnrollmentRequest } from "./identityPortalEnrollmentSession"

export async function startIdentityProfileHost(options: IdentityEnrollmentOptions): Promise<void> {
  const ensureCurrent = () => {
    options.signal?.throwIfAborted()
    if (!isCurrentIdentityProfile(options.profile)) throw new Error("Local Identity changed before enrollment approval")
  }
  ensureCurrent()
  const relayUrls = browserRelayUrls()
  if (typeof window === "undefined") {
    const { runIdentityEnrollment } = await import("./identityPortalEnrollmentSession")
    return runIdentityEnrollment({ ...options, relayUrls, ensureCurrent })
  }
  const worker = new Worker(new URL("./identityPortalEnrollmentWorker.ts", import.meta.url), {
    type: "module", name: "identity-enrollment",
  })
  let abort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => reject(options.signal?.reason)
      options.signal?.addEventListener("abort", abort, { once: true })
      worker.onerror = event => {
        event.preventDefault()
        reject(new Error(event.message || "Identity enrollment worker stopped"))
      }
      worker.onmessageerror = () => reject(new Error("Identity enrollment worker reply could not be decoded"))
      worker.onmessage = ({ data }: MessageEvent<IdentityEnrollmentWorkerReply>) => {
        void handleIdentityEnrollmentReply(data, worker, options, ensureCurrent, resolve).catch(reject)
      }
      worker.postMessage({ kind: "start-identity-enrollment", profile: captureIdentityProfile(options.profile),
        origin: options.portalOrigin, relayUrls } satisfies IdentityEnrollmentWorkerRequest)
    })
  } finally {
    if (abort) options.signal?.removeEventListener("abort", abort)
    worker.terminate()
  }
}

async function handleIdentityEnrollmentReply(reply: IdentityEnrollmentWorkerReply, worker: Worker,
  options: IdentityEnrollmentOptions, ensureCurrent: () => void, resolve: () => void): Promise<void> {
  switch (reply.kind) {
    case "invite": options.onInvite(reply.url); return
    case "status": options.onStatus(reply.message); return
    case "approval": {
      ensureCurrent()
      const decision = await options.onRequest(reply.request)
      ensureCurrent()
      worker.postMessage({ kind: "decision", decision } satisfies IdentityEnrollmentWorkerRequest)
      return
    }
    case "done": ensureCurrent(); resolve(); return
    case "error": throw new Error(reply.message)
  }
}
