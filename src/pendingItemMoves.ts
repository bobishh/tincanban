import { shallowRef } from "vue"
import { moveEntity, restoreAndMove, setEntityArchived } from "./domain/commandBasicHandlers"
import type { Command } from "./domain/commands"
import { isItem, type WorkspaceDocumentV2 } from "./domain/model"

type ItemMove = Extract<Command, { kind: "moveEntity" | "restoreAndMove" | "setEntityArchived" }>
type PendingMove = { workspaceId: string; command: ItemMove; nowIso: string }
const pending = shallowRef<PendingMove[]>([])
let lastProjection: { base: WorkspaceDocumentV2; moves: PendingMove[]; projected: WorkspaceDocumentV2 } | undefined

// Presentation only. Commands still validate and commit against durable state.
export function beginPendingItemMove(doc: WorkspaceDocumentV2, command: Command): () => void {
  if ((command.kind !== "moveEntity" && command.kind !== "restoreAndMove" && command.kind !== "setEntityArchived") ||
    !isItem(doc.entities[command.entityId])) return () => {}
  const entry = { workspaceId: doc.id, command, nowIso: new Date().toISOString() }
  pending.value = [...pending.value, entry]
  return () => {
    lastProjection = undefined
    pending.value = pending.value.filter(move => move !== entry)
  }
}

export function clearPendingItemMoves(): void {
  pending.value = []
  lastProjection = undefined
}

export function projectPendingItemMoves(doc: WorkspaceDocumentV2): WorkspaceDocumentV2 {
  const pendingMoves = pending.value
  if (lastProjection?.base === doc && lastProjection.moves === pendingMoves) return lastProjection.projected
  const moves = pendingMoves.filter(move => move.workspaceId === doc.id)
  if (!moves.length) { lastProjection = undefined; return doc }
  const entities = { ...doc.entities }
  const projected = { ...doc, entities }
  // Preparation reads the committed rows. Only rows accessed by the mutation
  // need private scalars and placement, including any siblings it reranks.
  const draft = { ...projected, entities: entitiesForPendingMove(entities) }
  for (const move of moves) {
    const context = { nowIso: move.nowIso, beforeHeads: [] }
    const command = move.command
    const prepared = command.kind === "moveEntity" ? moveEntity(projected, command, context)
      : command.kind === "restoreAndMove" ? restoreAndMove(projected, command, context)
      : setEntityArchived(projected, command, context)
    // A concurrently removed target cannot be previewed. The durable command
    // reports its validation error and this view keeps the committed placement.
    if (prepared.ok) prepared.value.apply(draft)
  }
  lastProjection = { base: doc, moves: pendingMoves, projected }
  return projected
}

function entitiesForPendingMove(entities: WorkspaceDocumentV2["entities"]): WorkspaceDocumentV2["entities"] {
  const copied = new Set<string>()
  return new Proxy(entities, {
    get(target, key, receiver) {
      if (typeof key !== "string" || !Object.hasOwn(target, key)) return Reflect.get(target, key, receiver) as unknown
      const entity = target[key]!
      if (copied.has(key) || entity.kind === "application_source") return entity
      const copy = { ...entity, placement: { ...entity.placement } }
      target[key] = copy
      copied.add(key)
      return copy
    },
  })
}
