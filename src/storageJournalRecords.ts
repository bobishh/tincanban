import type { TransactionReceipt } from "./domain/model"

export type StoredReceiptRecord = {
  id: string
  workspaceId: string
  transactionId: string
  receipt: TransactionReceipt
}

/** Small local-only counter for changes after the currently active compact basis. */
export type StoredHistoryProgress = {
  id: string
  workspaceId: string
  baselineId: string | null
  admittedChanges: number
  encodedBytes: number
  transitionId?: string
  transitionPreviousBaselineId?: string | null
}

export type WorkspaceEngineCheckpoint = { bytes: string; configuration: string; authorityFingerprint: string; invitationId?: string; reviewPending?: boolean }
export type WorkspaceAdmissionIndexKey = string | [authorityKey: string, review: "empty"]

export type StoredWorkspaceRevision = {
  id: string
  workspaceId: string
  revision: string
  recoveryId?: string
  recoveryPending?: boolean
  authorityIntent?: { id: string; personId: string; previous: unknown; projected: unknown; access?: "active" | "retired" }
  projectionOwner?: string
  admissionKey?: WorkspaceAdmissionIndexKey
  workspaceEngine?: WorkspaceEngineCheckpoint
  editorHeads?: string[]
}

type CausalChangeDecision = {
  hash: string
  status: { type: "admitted"; role: "owner" | "editor" | "visitor" | "automation" }
    | { type: "quarantined" | "pending"; reason: string }
}

export type WorkspaceReviewMetadata = {
  /** Local presentation state; never changes a decision's admission status. */
  dismissedHashes?: string[]
}

type StoredAdmissionCheckpoint = {
  policy: string
  inputHash: string
  projectionHeads: string[]
  decisionsHash: string
  /** Effective authority and verified proofs of this exact local raw history. */
  admittedBase?: { authorityIdentity: string; evidenceHash: string }
  /** Integrity chain stored only in the local delta journal. */
  incremental?: true
}

export type StoredCausalEvidence = WorkspaceReviewMetadata & {
  bytes: Uint8Array
  decisions: CausalChangeDecision[]
  authorizationEvidence?: unknown[]
  /** Bound to the raw evidence and admitted projection in this atomic local commit. */
  admissionCheckpoint?: StoredAdmissionCheckpoint
}

export type StoredWorkspaceSnapshot = {
  archiveRequired?: boolean
  id: string
  workspaceId: string
  title: string
  ownerPersonId?: string
  archivedAt?: string | null
  heads: string[]
  bytes: Uint8Array
  review?: WorkspaceReviewMetadata
  causalEvidence?: StoredCausalEvidence
  /** Locally admitted history basis. Source evidence stays in the archive row. */
  receivedHistory?: { baselineId: string; excludedLocalChangeHashes: string[] }
  savedAt: string
}

export function storedReviewMetadata(snapshot: StoredWorkspaceSnapshot | undefined): WorkspaceReviewMetadata | undefined {
  const dismissedHashes = (snapshot?.review ?? snapshot?.causalEvidence)?.dismissedHashes
  return dismissedHashes && { dismissedHashes }
}

export type StoredReceivedHistoryBaseline = {
  id: string
  workspaceId: string
  stageId: string
  state: "staged" | "active" | "restored"
  previousBaselineId?: string
  signedJson: Uint8Array
  document: Uint8Array
  /** Public routing only; encrypted basis ciphertext remains in encryptedObjects. */
  wire?: unknown
  /** Exact encrypted archive objects retained for offline Native re-verification. */
  encryptedObjects: Array<{ ciphertextId: string; object: unknown }>
  /** Bounded plaintext proof objects from an authenticated peer bootstrap. This proves public owner authority, not ciphertext correspondence. */
  peerProofs?: { version: 1; objects: Array<{ objectId: string; bytes: Uint8Array }> }
  expectedWorkspaceRevision?: string
  controlJson?: Uint8Array
  baselineId?: string
  activatedAt?: string
  createdAt: string
} & (HistoryStorageBinding | { scopeId?: never; keyEpoch?: never; pinnedStorage?: never })

export type HistoryStorageBinding = { scopeId: string; keyEpoch: number; pinnedStorage: Record<string, unknown> }


export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"))
  })
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"))
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"))
  })
}
