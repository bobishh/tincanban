import { applyChanges, decodeChange, free, getBackend, getHeads, hasHeads, load, merge, save, type Doc } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../domain/model"

export type LocalCausalSourceRequest = {
  workspaceId: string
  ownerPersonId: string
  baseHeads: string[]
  evidenceBytes: Uint8Array
  changeHash: string
  changeBytes: Uint8Array
}

export type RemoteCausalSourceRequest = {
  kind: "remote-causal-source"
  workspaceId: string
  evidenceBytes: Uint8Array
  remoteBytes: Uint8Array
}

export function prepareRemoteCausalSource(request: RemoteCausalSourceRequest) {
  let raw = load<WorkspaceDocumentV2>(request.evidenceBytes)
  let remote: Doc<WorkspaceDocumentV2> | undefined
  try {
    remote = load<WorkspaceDocumentV2>(request.remoteBytes)
    if (raw.id !== request.workspaceId || remote.id !== raw.id || remote.ownerPersonId !== raw.ownerPersonId) {
      throw new Error("Stored causal history belongs to another workspace")
    }
    const heads = getHeads(raw).sort()
    const incomingHashes = changesAdded(raw, remote)
    const ownerPersonId = raw.ownerPersonId
    raw = merge(raw, remote)
    return { id: request.workspaceId, ownerPersonId, heads, rawBytes: save(raw), incomingHashes }
  } finally {
    if (remote) free(remote)
    free(raw)
  }
}

export async function prepareLocalCausalSource(request: LocalCausalSourceRequest,
  readAdmitted: () => Promise<Doc<WorkspaceDocumentV2> | null>) {
  let raw = load<WorkspaceDocumentV2>(request.evidenceBytes)
  try {
    if (raw.id !== request.workspaceId || raw.ownerPersonId !== request.ownerPersonId) {
      throw new Error("Stored causal history belongs to another workspace")
    }
    const heads = getHeads(raw).sort()
    const incomingHashes: string[] = []
    if (!hasHeads(raw, request.baseHeads)) {
      const admitted = await readAdmitted()
      if (!admitted) throw new Error("The admitted workspace is unavailable")
      try {
        if (admitted.id !== request.workspaceId || admitted.ownerPersonId !== request.ownerPersonId ||
            getHeads(admitted).sort().join() !== request.baseHeads.join()) {
          throw new Error("The admitted workspace changed while preparing this edit")
        }
        for (const hash of changesAdded(raw, admitted)) incomingHashes.push(hash)
        raw = merge(raw, admitted)
      } finally { free(admitted) }
    }
    if (!hasHeads(raw, [request.changeHash])) {
      const change = decodeChange(request.changeBytes)
      if (change.hash !== request.changeHash || change.deps.sort().join() !== request.baseHeads.join()) {
        throw new Error("Local edit does not extend the admitted workspace")
      }
      ;[raw] = applyChanges(raw, [request.changeBytes])
      if (!hasHeads(raw, [request.changeHash])) throw new Error("Local edit is missing a causal dependency")
      incomingHashes.push(request.changeHash)
    }
    return { id: request.workspaceId, ownerPersonId: request.ownerPersonId, heads, rawBytes: save(raw), incomingHashes }
  } finally { free(raw) }
}

function changesAdded(base: Doc<WorkspaceDocumentV2>, source: Doc<WorkspaceDocumentV2>): string[] {
  return getBackend(base).getChangesAdded(getBackend(source)).map(change => decodeChange(change).hash)
}
