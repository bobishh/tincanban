import { sha256 } from "@noble/hashes/sha2.js"
import { BrowserMeshStore } from "@meta-uber/mesh-browser-store"
import { canonicalizeJson, sha256Base64Url, toBase64Url } from "../domain/identity"
import { WORKSPACE_RECOVERY_STORES } from "../workspaceRecoveryStores"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"

const PRIVATE_DATABASE = "tincanban-private-workspace-recovery-v1"
const PRIVATE_STORE = "records"
const encoder = new TextEncoder()
export type StoredWorkspaceRecoveryCopy = { kind: "workspace-recovery-copy" | "workspace-recovery-import"; version: 1; personId: string; workspaceId: string; recoveryId: string;
  digest: string; journal: WorkspaceRecoveryJournal }
function exactBinding(workspaceId: string, personId: string, recoveryId: string): void {
  if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 256 ||
      typeof personId !== "string" || !personId || personId.length > 512 ||
      typeof recoveryId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(recoveryId)) {
    throw new Error("Invalid workspace recovery journal binding")
  }
}

// Type tags make digest serialization distinguish byte arrays from ordinary objects,
// while preserving every JSON key as data (including prototype-special names).
function digestTree(value: unknown): unknown {
  if (value === undefined) return ["undefined"]
  if (value === null) return ["null"]
  if (typeof value === "string") return ["string", value]
  if (typeof value === "boolean") return ["boolean", value]
  if (typeof value === "number" && Number.isFinite(value)) return ["number", value]
  if (value instanceof Uint8Array) return ["uint8array", value.length, toBase64Url(value)]
  if (Array.isArray(value)) return ["array", value.map(digestTree)]
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return ["object", Object.keys(value).sort().map(key => [key, digestTree((value as Record<string, unknown>)[key])])]
  }
  throw new Error("Workspace recovery journal contains an unsupported value")
}
function digest(value: unknown): string { return hashText(canonicalizeJson(digestTree(value))) }
function hashText(value: string): string { return toBase64Url(sha256(encoder.encode(value))) }
export function openPrivateRecoveryStore() { return new BrowserMeshStore(PRIVATE_DATABASE, [PRIVATE_STORE]) }
async function bindingKey(kind: "copy" | "import", personId: string, workspaceId: string, recoveryId: string): Promise<string> {
  const hash = await sha256Base64Url(encoder.encode(canonicalizeJson([kind, personId, workspaceId, recoveryId])))
  return `workspace-recovery.v1.${kind}.${hash}`
}
function captureCopy(value: unknown, personId: string, workspaceId: string, recoveryId: string,
  kind: StoredWorkspaceRecoveryCopy["kind"] = "workspace-recovery-copy"): StoredWorkspaceRecoveryCopy {
  const copy = value as StoredWorkspaceRecoveryCopy
  if (!copy || copy.kind !== kind || copy.version !== 1 || copy.personId !== personId ||
      copy.workspaceId !== workspaceId || copy.recoveryId !== recoveryId || !copy.journal || copy.digest !== digest(copy.journal)) {
    throw new Error("Stored workspace recovery copy is malformed")
  }
  return copy
}
/** Read detached preserved rows. Returned data carries no activation or authority. */
export async function readStoredWorkspaceRecoveryCopy(personId: string, workspaceId: string, recoveryId: string): Promise<StoredWorkspaceRecoveryCopy | undefined> {
  exactBinding(workspaceId, personId, recoveryId)
  const key = await bindingKey("copy", personId, workspaceId, recoveryId)
  const value = await openPrivateRecoveryStore().get<unknown>(PRIVATE_STORE, key)
  if (value === undefined) return undefined
  return captureCopy(value, personId, workspaceId, recoveryId)
}

/** Read detached full imported rows kept before the active journal is materialized. */
export async function readStoredWorkspaceRecoveryImport(personId: string, workspaceId: string, recoveryId: string): Promise<StoredWorkspaceRecoveryCopy | undefined> {
  exactBinding(workspaceId, personId, recoveryId)
  const key = await bindingKey("import", personId, workspaceId, recoveryId)
  const value = await openPrivateRecoveryStore().get<unknown>(PRIVATE_STORE, key)
  if (value === undefined) return undefined
  return captureCopy(value, personId, workspaceId, recoveryId, "workspace-recovery-import")
}

/** Retain the exact source before publishing a recovered checkpoint. */
export async function retainWorkspaceRecoveryJournal(personId: string, workspaceId: string, recoveryId: string,
  kind: "copy" | "import", original: WorkspaceRecoveryJournal, ensureCurrent: () => void): Promise<void> {
  exactBinding(workspaceId, personId, recoveryId)
  const journal = structuredClone(original)
  if (Object.keys(journal).length !== WORKSPACE_RECOVERY_STORES.length || WORKSPACE_RECOVERY_STORES.some(name =>
    !Array.isArray(journal[name]) || journal[name].some(row => !row || !row.value || typeof row.value !== "object" ||
      (row.value as { id?: unknown }).id !== row.id || (row.value as { workspaceId?: unknown }).workspaceId !== workspaceId))) {
    throw new Error("Original workspace recovery records are malformed")
  }
  const key = await bindingKey(kind, personId, workspaceId, recoveryId)
  const recordKind = kind === "copy" ? "workspace-recovery-copy" : "workspace-recovery-import"
  const candidate: StoredWorkspaceRecoveryCopy = { kind: recordKind, version: 1, personId, workspaceId, recoveryId,
    journal, digest: digest(journal) }
  ensureCurrent()
  await openPrivateRecoveryStore().updateRecords(PRIVATE_STORE, [key], ([value]) => {
    ensureCurrent()
    if (value !== undefined) {
      if (captureCopy(value, personId, workspaceId, recoveryId, recordKind).digest !== candidate.digest) throw new Error("Workspace recovery source changed")
      return { writes: [], result: undefined }
    }
    return { writes: [{ key, value: candidate }], result: undefined }
  })
}
