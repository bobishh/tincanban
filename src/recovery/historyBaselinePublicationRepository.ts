import { sha256Base64Url } from "@meta-uber/mesh-identity"
import type { HistoryPreparationIdentity } from "@meta-uber/mesh-replication/history-preparation-journal"
import { BrowserMeshStore } from "@meta-uber/mesh-browser-store"
import { parseWireHistoryBaseline, type WireHistoryBaseline } from "../product-replica"

const STORE = "records"
const encoder = new TextEncoder()
export type WorkspaceHistoryPublication = {
  kind: "workspace-history-publication"
  version: 1
  workspaceId: string
  publicationId: string
  wire: WireHistoryBaseline
  preparations: HistoryPreparationIdentity[]
  savedAt: string
}

function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some(key => !Object.hasOwn(value, key))) throw new Error("Invalid history publication record")
}

function capturePublication(value: unknown): WorkspaceHistoryPublication {
  const cloned = structuredClone(value)
  exact(cloned, ["kind", "version", "workspaceId", "publicationId", "wire", "preparations", "savedAt"])
  if (!validPublicationIdentity(cloned)) {
    throw new Error("Invalid history publication record")
  }
  const wire = parseWireHistoryBaseline(cloned.wire)
  if (wire.basis.context.workspaceId !== cloned.workspaceId) throw new Error("History publication workspace mismatch")
  const preparations = capturePreparations(cloned.preparations as unknown[], cloned.workspaceId)
  return { kind: "workspace-history-publication", version: 1, workspaceId: cloned.workspaceId,
    publicationId: cloned.publicationId, wire, preparations, savedAt: cloned.savedAt }
}
function validPublicationIdentity(value: Record<string, unknown>): value is Record<string, unknown> &
  { workspaceId: string; publicationId: string; savedAt: string; preparations: unknown[] } {
  return value.kind === "workspace-history-publication" && value.version === 1 &&
    typeof value.workspaceId === "string" && Boolean(value.workspaceId) && value.workspaceId.length <= 256 &&
    typeof value.publicationId === "string" && /^[0-9a-f-]{36}$/.test(value.publicationId) &&
    typeof value.savedAt === "string" && Number.isFinite(Date.parse(value.savedAt)) &&
    Array.isArray(value.preparations) && value.preparations.length >= 1 && value.preparations.length <= 8
}
function capturePreparations(value: unknown[], workspaceId: string): HistoryPreparationIdentity[] {
  const preparations = value.map(item => structuredClone(item) as HistoryPreparationIdentity)
  const transitions = new Set<string>()
  for (const preparation of preparations) {
    if (preparation.workspaceId !== workspaceId || transitions.has(preparation.transitionId)) {
      throw new Error("History publication preparation scope mismatch")
    }
    transitions.add(preparation.transitionId)
  }
  return preparations
}

/** List exact owner-published wire heads without reading or rewriting archive evidence. */
export async function listWorkspaceHistoryPublications(workspaceId: string): Promise<WorkspaceHistoryPublication[]> {
  if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 256) throw new Error("Invalid history workspace")
  const digest = await sha256Base64Url(encoder.encode(workspaceId))
  const prefix = `meta-mesh.history-publication.v1.${digest}.${workspaceId}.`
  const persistence = new BrowserMeshStore("tincanban-history-preparations-v1", ["records"])
  const result: WorkspaceHistoryPublication[] = []
  let after: string | undefined
  while (true) {
    const page = await persistence.scan<unknown>(STORE, prefix, after, 64)
    if (page.entries.length > 64 || page.nextAfter !== null && page.nextAfter !== page.entries.at(-1)?.key) throw new Error("Invalid durable history publication page")
    after = appendPublicationPage(page.entries, prefix, workspaceId, after, result)
    if (page.nextAfter === null) return result
    if (!page.entries.length) throw new Error("History publication scan made no progress")
  }
}
function appendPublicationPage(entries: Array<{ key: string; value: unknown }>, prefix: string, workspaceId: string,
  after: string | undefined, output: WorkspaceHistoryPublication[]): string | undefined {
  for (const entry of entries) {
    if (!entry.key.startsWith(prefix) || after !== undefined && entry.key <= after) throw new Error("History publication ordering changed")
    const publication = capturePublication(typeof entry.value === "string" ? JSON.parse(entry.value) : entry.value)
    if (publication.workspaceId !== workspaceId || entry.key !== prefix + publication.publicationId) throw new Error("History publication key mismatch")
    output.push(publication)
    after = entry.key
  }
  return after
}
