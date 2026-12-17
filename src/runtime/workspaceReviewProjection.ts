import * as Automerge from "@automerge/automerge/slim"
import { createWorkspaceViewReader } from "../crdtHistory"
import type { executeReviewedWorkspaceChange } from "../domain/commands"
import { canonicalizeJson } from "../domain/identity"
import type { WorkspaceDocumentV2, WorkspaceEntity } from "../domain/model"
import type { StoredCausalEvidence } from "../storageJournalRecords"

export type ReviewEvidence = Pick<StoredCausalEvidence, "bytes" | "decisions" | "dismissedHashes"> &
  { admittedBytes?: Uint8Array }

export function projectCausalReview(evidence: ReviewEvidence | null) {
  if (!evidence) return []
  const reviewable = evidence.decisions.filter(decision => decision.status.type !== "admitted")
  if (!reviewable.length) return []
  const raw = Automerge.load<WorkspaceDocumentV2>(evidence.bytes)
  try {
    const changes = Automerge.getChangesMetaSince(raw, [])
    const byHash = new Map(changes.map(change => [change.hash, change]))
    const readView = createWorkspaceViewReader(raw)
    const dismissed = new Set(evidence.dismissedHashes ?? [])
    const resolved = resolvedReviewLinks(evidence, raw, changes)
    return reviewable.map(decision => ({ ...reviewEntry(readView, decision, byHash.get(decision.hash)),
      dismissed: dismissed.has(decision.hash) || resolved.has(decision.hash), resolved: resolved.has(decision.hash) }))
  } finally { Automerge.free(raw) }
}

export function projectCausalReviewPatch(evidence: ReviewEvidence | null, changeHash: string): ReviewPatch {
  if (!evidence) throw new Error("No quarantined workspace history is available")
  if (evidence.decisions.find(item => item.hash === changeHash)?.status.type !== "quarantined") {
    throw new Error("Only quarantined changes can be reviewed")
  }
  const raw = Automerge.load<WorkspaceDocumentV2>(evidence.bytes)
  try {
    const changes = Automerge.getChangesMetaSince(raw, [])
    if (resolvedReviewLinks(evidence, raw, changes).has(changeHash)) throw new Error("This review already has an authorized change")
    const change = changes.find(item => item.hash === changeHash)
    if (!change) throw new Error("Quarantined change bytes are unavailable")
    const { root, entities } = reviewedPatch(Automerge.view(raw, change.deps), Automerge.view(raw, [changeHash]))
    return { root, entities }
  } finally { Automerge.free(raw) }
}

function reviewEntry(readView: ReturnType<typeof createWorkspaceViewReader>, decision: WorkspaceStorageDecision,
  change: ReturnType<typeof Automerge.getChangesMetaSince>[number] | undefined) {
  const transaction = parseTransaction(change?.message)
  let preview: string[] = []
  if (change) {
    try {
      const before = readView(change.deps)
      const candidate = readView([decision.hash])
      // Views share their parent handle; free the raw document once at caller.
      preview = reviewedPatch(before, candidate).preview
    } catch { preview = ["Draft content is available, but its field preview could not be built."] }
  }
  return { hash: decision.hash, status: decision.status as { type: "quarantined" | "pending"; reason: string }, preview,
    actor: change?.actor ?? "Unknown", time: change?.time ?? 0,
    action: typeof transaction.action === "string" ? transaction.action : "Workspace change",
    ...(typeof transaction.personId === "string" ? { personId: transaction.personId } : {}),
    ...(typeof transaction.deviceId === "string" ? { deviceId: transaction.deviceId } : {}) }
}

type WorkspaceStorageDecision = ReviewEvidence["decisions"][number]

export function resolvedReviewLinks(evidence: ReviewEvidence,
  raw: Automerge.Doc<WorkspaceDocumentV2>, changes = Automerge.getChangesMetaSince(raw, [])): Map<string, string> {
  const decisions = new Map(evidence.decisions.map(decision => [decision.hash, decision.status.type]))
  const admitted = evidence.admittedBytes && Automerge.load(evidence.admittedBytes)
  try {
    const isAdmitted = (hash: string) => admitted ? Automerge.hasHeads(admitted, [hash]) : decisions.get(hash) === "admitted"
    const resolved = new Map<string, string>()
    for (const change of changes) {
      const transaction = parseTransaction(change.message)
      const sourceHash = transaction.sourceChangeHash
      if (transaction.action === "reviewQuarantinedChange" && typeof sourceHash === "string" &&
        decisions.get(sourceHash) === "quarantined" && isAdmitted(change.hash)) {
        resolved.set(sourceHash, change.hash)
      }
    }
    return resolved
  } finally { if (admitted) Automerge.free(admitted) }
}

function parseTransaction(message?: string | null) {
  try { return message ? JSON.parse(message) as Record<string, unknown> : {} }
  catch { return {} }
}

type ReviewPatch = Parameters<typeof executeReviewedWorkspaceChange>[2]

function reviewedPatch(before: Automerge.Doc<WorkspaceDocumentV2>, candidate: Automerge.Doc<WorkspaceDocumentV2>): ReviewPatch & { preview: string[] } {
  const root = reviewRootFields(before, candidate)
  const entityIds = [...new Set([...Object.keys(before.entities), ...Object.keys(candidate.entities)])].sort()
  const entities: ReviewPatch["entities"] = []
  for (const id of entityIds) entities.push(...reviewEntity(before, candidate, id, root.preview))
  return { root: root.values as Parameters<typeof executeReviewedWorkspaceChange>[2]["root"], entities, preview: root.preview }
}

function reviewRootFields(before: Automerge.Doc<WorkspaceDocumentV2>, candidate: Automerge.Doc<WorkspaceDocumentV2>) {
  const values: Record<string, unknown> = {}
  const preview: string[] = []
  const keys = ["title", "archivedAt", "migration", "leads", "documents", "templates", "artifacts"] as const
  for (const key of keys) {
    const oldHas = Object.prototype.hasOwnProperty.call(before, key)
    const nextHas = Object.prototype.hasOwnProperty.call(candidate, key)
    if (!fieldChanged(oldHas, nextHas, before[key], candidate[key])) continue
    values[key] = nextHas ? cloneJson(candidate[key]) : undefined
    preview.push(`${key}: ${formatReviewValue(oldHas ? before[key] : undefined)} → ${formatReviewValue(nextHas ? candidate[key] : undefined)}`)
  }
  return { values, preview }
}

function reviewEntity(before: Automerge.Doc<WorkspaceDocumentV2>, candidate: Automerge.Doc<WorkspaceDocumentV2>, id: string,
  preview: string[]): ReviewPatch["entities"] {
  const oldHas = Object.prototype.hasOwnProperty.call(before.entities, id)
  const nextHas = Object.prototype.hasOwnProperty.call(candidate.entities, id)
  if (!fieldChanged(oldHas, nextHas, before.entities[id], candidate.entities[id])) return []
  if (!oldHas || !nextHas) {
    preview.push(`Entity ${id}: ${oldHas ? "present" : "absent"} → ${nextHas ? formatReviewValue(candidate.entities[id]) : "removed"}`)
    return [{ id, value: nextHas ? cloneJson(candidate.entities[id]!) : null }]
  }
  return [reviewEntityFields(before.entities[id]!, candidate.entities[id]!, id, preview)]
}

function reviewEntityFields(before: WorkspaceEntity, candidate: WorkspaceEntity, id: string, preview: string[]) {
  const oldFields = before as unknown as Record<string, unknown>
  const nextFields = candidate as unknown as Record<string, unknown>
  const changes: Record<string, unknown> = {}
  const removedKeys: string[] = []
  for (const key of new Set([...Object.keys(oldFields), ...Object.keys(nextFields)])) {
    const oldHas = Object.prototype.hasOwnProperty.call(oldFields, key)
    const nextHas = Object.prototype.hasOwnProperty.call(nextFields, key)
    if (!fieldChanged(oldHas, nextHas, oldFields[key], nextFields[key])) continue
    if (nextHas) changes[key] = cloneJson(nextFields[key])
    else removedKeys.push(key)
    preview.push(`${String(nextFields.title ?? oldFields.title ?? id)} · ${key}: ${formatReviewValue(oldFields[key])} → ${formatReviewValue(nextFields[key])}`)
  }
  return { id, changes, removedKeys }
}

function fieldChanged(oldHas: boolean, nextHas: boolean, oldValue: unknown, nextValue: unknown): boolean {
  return oldHas !== nextHas || (oldHas && canonicalizeJson(oldValue) !== canonicalizeJson(nextValue))
}

function cloneJson<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }

function formatReviewValue(value: unknown): string {
  if (value === undefined) return "empty"
  if (typeof value === "string") return `“${value.length > 160 ? `${value.slice(0, 157)}…` : value}”`
  const rendered = JSON.stringify(value)
  return rendered.length > 160 ? `${rendered.slice(0, 157)}…` : rendered
}
