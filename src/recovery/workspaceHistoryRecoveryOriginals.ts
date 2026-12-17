import { decodeChange } from "@automerge/automerge/slim"
import { canonicalizeJson } from "../domain/identity"
import type { WorkspaceRecoveryJournal, WorkspaceRecoveryJournalRow } from "./workspaceHistoryRecoveryDecode"

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value))
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const heads = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 256 && value.every(hash) && new Set(value).size === value.length

function validReceipt(receipt: Record<string, unknown>, transactionId: string): boolean {
  return receipt.transactionId === transactionId && hash(receipt.changeHash) && receipt.saved === true &&
    heads(receipt.beforeHeads) && heads(receipt.afterHeads) && receipt.afterHeads.includes(receipt.changeHash) &&
    Array.isArray(receipt.changedEntityIds) && receipt.changedEntityIds.length <= 1_048_576 &&
    !receipt.changedEntityIds.some(id => typeof id !== "string" || !id || id.length > 256)
}

/** Materialize transaction receipts only. Original changes and proofs stay in the preserved import. */
export function recoverWorkspaceReceipts(journal: WorkspaceRecoveryJournal, workspaceId: string): WorkspaceRecoveryJournalRow[] {
  const receipts = new Map<string, WorkspaceRecoveryJournalRow>()
  const put = (row: WorkspaceRecoveryJournalRow) => {
    const value = row.value
    if (!isRecord(value) || value.workspaceId !== workspaceId || value.id !== row.id ||
        typeof value.transactionId !== "string" || !value.transactionId || value.transactionId.length > 256 ||
        row.id !== `${workspaceId}:${value.transactionId}` || !isRecord(value.receipt)) {
      throw new Error("Recovered transaction receipt has an invalid workspace or physical key")
    }
    const receipt = value.receipt
    if (!validReceipt(receipt, value.transactionId)) {
      throw new Error("Recovered transaction receipt has an invalid original binding")
    }
    const prior = receipts.get(row.id)
    if (prior && canonicalizeJson(prior.value) !== canonicalizeJson(value)) throw new Error("Recovered transaction receipts conflict")
    if (!prior) receipts.set(row.id, structuredClone(row))
  }
  for (const row of journal.receipts) put(row)
  for (const row of journal.deltas) {
    const delta = row.value
    if (!isRecord(delta) || delta.id !== row.id || delta.workspaceId !== workspaceId || !isRecord(delta.command) ||
        !isRecord(delta.command.receipt) || !(delta.command.changeBytes instanceof Uint8Array)) {
      throw new Error("Recovered delta receipt has an invalid original binding")
    }
    const { receipt, changeBytes } = delta.command
    if (decodeChange(changeBytes).hash !== receipt.changeHash) throw new Error("Recovered delta receipt does not match its change hash")
    const id = `${workspaceId}:${receipt.transactionId}`
    put({ id, value: { id, workspaceId, transactionId: receipt.transactionId, receipt } })
  }
  return [...receipts.values()]
}
