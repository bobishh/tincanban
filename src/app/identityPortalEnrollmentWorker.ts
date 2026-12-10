import type { LocalProfile } from "../domain/identity"
import { runIdentityEnrollment, type IdentityEnrollmentRequest } from "./identityPortalEnrollmentSession"

export type IdentityEnrollmentWorkerRequest =
  | { kind: "start-identity-enrollment"; profile: LocalProfile; origin: string; relayUrls?: string[] }
  | { kind: "decision"; decision: "approve" | "reject" }

export type IdentityEnrollmentWorkerReply =
  | { kind: "invite"; url: string }
  | { kind: "status"; message: string }
  | { kind: "approval"; request: IdentityEnrollmentRequest }
  | { kind: "done" }
  | { kind: "error"; message: string }

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<IdentityEnrollmentWorkerRequest>) => void) | null
  postMessage(reply: IdentityEnrollmentWorkerReply): void
}

scope.onmessage = ({ data }) => {
  if (data.kind !== "start-identity-enrollment") return
  scope.onmessage = null
  void runIdentityEnrollment({ profile: data.profile, portalOrigin: data.origin, relayUrls: data.relayUrls,
    onInvite: url => scope.postMessage({ kind: "invite", url }),
    onStatus: message => scope.postMessage({ kind: "status", message }),
    onRequest: request => new Promise(resolve => {
      scope.onmessage = event => {
        if (event.data.kind !== "decision") return
        scope.onmessage = null
        resolve(event.data.decision)
      }
      scope.postMessage({ kind: "approval", request })
    }),
  }).then(() => scope.postMessage({ kind: "done" }), error =>
    scope.postMessage({ kind: "error", message: error instanceof Error ? error.message : String(error) }))
}
