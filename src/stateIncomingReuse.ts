import type { WorkspaceStorage, WorkspaceTransactionContext } from "./storage"
import type { WorkspaceDocumentV2 } from "./domain/model"
import type { LocalProfile } from "./domain/identity"
import { localWorkspaceAdmissionAuthority } from "./sync/changeAuthorization"
import { admissionPolicy } from "./sync/workspaceAdmissionCheckpoint"
import { equalIncomingPacket, fullyVerifiedIncomingInput, type VerifiedIncomingAdmission } from "./stateIncomingReuseEquality"
import { recentIncomingPackets, type IncomingPacket, type IncomingPacketEntry } from "./stateIncomingPacketCache"

type Context = Awaited<ReturnType<typeof localWorkspaceAdmissionAuthority>>
const maximumBytes = 32 * 1024 * 1024

/** Only successfully committed, privately copied packets can authorize a no-op. */
export async function reuseIncomingPacket(id: string, packet: IncomingPacket, transaction: WorkspaceTransactionContext,
  profile?: Pick<LocalProfile, "identity" | "certificate">) {
  const entry = recentIncomingPackets.get(id)
  if (!entry || entry.policy !== admissionPolicy() || entry.baselineId !== transaction.capturedBaselineId ||
      entry.bytes.length !== packet.bytes.length) return false
  const context = await localWorkspaceAdmissionAuthority(entry.root, profile)
  if (context.fingerprint !== entry.authority) return false
  const revision = transaction.capturedRevision ?? undefined
  if (!revision) return false
  if (revision !== entry.revision) {
    const frontier = await transaction.readDeltaFrontier()
    if (!sameAdmittedGeneration(entry, frontier)) return false
  }
  // Compare caller-owned bytes and proofs after the last asynchronous check.
  const current = await localWorkspaceAdmissionAuthority(entry.root, profile)
  return current.fingerprint === entry.authority && transaction.capturedRevision === revision && equalIncomingPacket(entry, packet)
}

function sameAdmittedGeneration(entry: IncomingPacketEntry, frontier: Awaited<ReturnType<WorkspaceStorage["readDeltaFrontier"]>>) {
  return Boolean(entry.generation && frontier && !frontier.invalidated && frontier.generation === entry.generation &&
    frontier.policy === entry.policy && frontier.authorityFingerprint === entry.authority)
}

export function copyIncomingPacket(bytes: Uint8Array, authorization: unknown): IncomingPacket {
  return { bytes: bytes.slice(), authorization: structuredClone(authorization) }
}

type IncomingPacketBinding = Omit<IncomingPacketEntry, keyof IncomingPacket>

export async function rememberIncomingPacket(packet: IncomingPacket, doc: IncomingPacketBinding["root"], storage: WorkspaceStorage,
  credentialFingerprint: string, profile?: Pick<LocalProfile, "identity" | "certificate">,
  admission?: VerifiedIncomingAdmission, baselineId?: string | null,
  boundRevision?: string): Promise<true | void> {
  const binding = await incomingPacketBinding(packet, doc, storage, credentialFingerprint, profile, admission, baselineId, boundRevision)
  if (!binding) return
  rememberIncomingPacketBinding(packet, binding)
  return true
}

async function incomingPacketBinding(packet: IncomingPacket, doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  storage: WorkspaceStorage, credentialFingerprint: string, profile?: Pick<LocalProfile, "identity" | "certificate">,
  admission?: VerifiedIncomingAdmission, baselineId?: string | null, boundRevision?: string): Promise<IncomingPacketBinding | undefined> {
  let context: Context
  // Lack of binding disables reuse; it cannot turn a durable success into an error.
  try {
    context = await localWorkspaceAdmissionAuthority(doc, profile)
    if (!admission || !fullyVerifiedIncomingInput(packet.authorization, admission)) return
  } catch { return }
  if (context.credentialFingerprint !== credentialFingerprint) return
  const revision = await readBoundPacketRevision(storage, doc.id, baselineId, boundRevision)
  const frontier = await storage.readDeltaFrontier(doc.id)
  const policy = admissionPolicy()
  if (!revision || (await localWorkspaceAdmissionAuthority(doc, profile)).fingerprint !== context.fingerprint ||
    await storage.readWorkspaceRevision(doc.id) !== revision) return
  let weight: number
  try { weight = packet.bytes.byteLength + JSON.stringify(packet.authorization).length * 2 } catch { return }
  if (weight > maximumBytes) return
  // An unchanged reread can happen after the delta basis was installed.
  // Bind this fully admitted packet to the same durable generation before caching it.
  const generation = currentPacketGeneration(frontier, doc.id, policy, context.fingerprint)
  return { root: { id: doc.id, ownerPersonId: doc.ownerPersonId }, policy,
    authority: context.fingerprint, revision, generation, baselineId: baselineId ?? null, weight }
}

function rememberIncomingPacketBinding(packet: IncomingPacket, binding: IncomingPacketBinding) {
  recentIncomingPackets.delete(binding.root.id)
  recentIncomingPackets.set(binding.root.id, { ...packet, ...binding })
  while (recentIncomingPackets.size > 8 || [...recentIncomingPackets.values()].reduce((sum, entry) => sum + entry.weight, 0) > maximumBytes)
    recentIncomingPackets.delete(recentIncomingPackets.keys().next().value!)
}

/** A newer write or basis belongs to a later admission. */
async function readBoundPacketRevision(storage: WorkspaceStorage, workspaceId: string,
  baselineId?: string | null, boundRevision?: string) {
  const revision = await storage.readWorkspaceRevision(workspaceId)
  if (boundRevision === undefined) return revision
  if (revision === boundRevision && (await storage.historyProgressForRead(workspaceId)).baselineId === (baselineId ?? null)) return revision
}

function currentPacketGeneration(frontier: Awaited<ReturnType<WorkspaceStorage["readDeltaFrontier"]>>,
  workspaceId: string, policy: string, authority: string): string | undefined {
  return frontier?.workspaceId === workspaceId && !frontier.invalidated && frontier.policy === policy &&
    frontier.authorityFingerprint === authority ? frontier.generation : undefined
}
