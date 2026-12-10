import type { RustMeshScopeRuntime } from "@meta-uber/mesh-replication/runtime"

export const scopeMethods = {
  beginAuthorizationTransfer: true,
  provideProofPage: true,
  provideCachedProofPage: true,
  acceptProofPage: true,
  continueProofReceive: true,
  receiveFrame: true,
  rejectDocumentReceive: true,
  completeSavedReceive: true,
  preparePublish: true,
  finishPublish: true,
} as const satisfies Partial<Record<Exclude<keyof RustMeshScopeRuntime, "free">, true>>
export type ScopeMethod = keyof typeof scopeMethods
export type ScopeRequestBody = { scopeId: number } & (
  | { kind: "create"; workspaceId: string; secret: string }
  | { kind: "call"; method: ScopeMethod; args: unknown[] }
  | { kind: "authorization-export"; document: Uint8Array; authorization: unknown }
  | { kind: "free" }
)
export type ScopeRequest = ScopeRequestBody & { id: number }
export type ScopeResponse = { id: number } & (
  | { result: unknown }
  | { error: string; fatal?: boolean }
)
