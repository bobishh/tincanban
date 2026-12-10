import type { LocalProfile } from "../domain/identity"
import { BLOB_CHUNK_BYTES } from "@meta-uber/mesh-blob"
import type { WorkspaceGrant } from "../domain/model"
import { defaultProofStore } from "../domain/proofs"
import { defaultStorage } from "../storage"
import { listPendingWorkspaceDepartures, readPendingWorkspaceDeparture, savePendingWorkspaceDeparture,
  updatePendingWorkspaceDeparture, type PendingWorkspaceDeparture } from "../storageWorkspaceDeparture"
import { hasLeftWorkspace, uniqueCertificates, type SessionEntry } from "./durableMeshBase"
import type { PeerStore, WorkspaceMeshCredential } from "./peerStore"
import { createWorkspaceDeparture, type WorkspaceDeparture } from "./meshRecords"
import { meshRecordSigning } from "./meshRecordSigning"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { publishConfirmedWorkspace } from "./workspaceSet"
import { localDepartureFiles } from "./workspaceDepartureFiles"

type Ports = {
  profile(): Promise<LocalProfile>
  store: PeerStore
  read(workspaceId: string): Promise<Uint8Array>
  heads(workspaceId: string): Promise<string[]>
  sessions(): SessionEntry[]
  flushPeer(workspaceId: string, endpoint: string): Promise<void>
  notify(): Promise<void>
  commit(credential: WorkspaceMeshCredential, departure: WorkspaceDeparture): Promise<void>
  publish(): Promise<void>
  close(workspaceId: string): Promise<void>
  pending(workspaceId: string, error: unknown): void
}

/** UI removal commits intent; this operation retains the final data until an authenticated durable receipt. */
export class WorkspaceDepartureDelivery {
  private readonly inFlight = new Set<string>()
  private nextScanAt = 0
  constructor(private readonly ports: Ports) {}

  async leave(workspaceId: string): Promise<void> {
    const profile = await this.ports.profile()
    const credential = await this.ports.store.getWorkspaceCredential(workspaceId)
    if (!credential) throw new Error("No workspace membership")
    if (credential.ownerPersonId === profile.identity.personId) throw new Error("Transfer ownership before leaving this workspace")
    if (await readPendingWorkspaceDeparture(workspaceId, profile.identity.personId) ||
      hasLeftWorkspace(credential, profile.identity.personId, credential.localGrant as WorkspaceGrant | undefined)) return
    await defaultStorage.withWorkspaceAuthorityMutation(workspaceId, async () => {
      const departure = await createWorkspaceDeparture(profile, workspaceId,
        (credential.localGrant as WorkspaceGrant | undefined)?.payload.accessEpoch ?? 1, await this.ports.heads(workspaceId),
        uniqueCertificates(profile, await defaultProofStore.listCertificates()),
        await meshRecordSigning(profile, credential, { kind: "departure" }, this.ports.store))
      const blobs = await localDepartureFiles(await this.ports.read(workspaceId), departure)
      await savePendingWorkspaceDeparture({ workspaceId, personId: profile.identity.personId, departure,
        blobs, delivered: false, removeCopy: false })
    })
    await this.ports.notify()
    this.nextScanAt = 0
    await this.flush()
  }

  async flush(): Promise<void> {
    if (Date.now() < this.nextScanAt) return
    this.nextScanAt = Date.now() + 1_000
    const profile = await this.ports.profile()
    for (const summary of await listPendingWorkspaceDepartures()) {
      if (summary.personId !== profile.identity.personId || this.inFlight.has(summary.workspaceId)) continue
      const sessions = this.ports.sessions().filter(entry => entry.workspaceId === summary.workspaceId && entry.remotePersonId !== summary.personId)
      if (!summary.delivered && sessions.length === 0) continue
      const pending = await readPendingWorkspaceDeparture(summary.workspaceId, summary.personId)
      if (!pending) throw new Error("Indexed workspace departure is unavailable")
      this.inFlight.add(pending.workspaceId)
      void this.finish(pending, sessions).catch(error => this.ports.pending(pending.workspaceId, error))
        .finally(() => this.inFlight.delete(pending.workspaceId))
    }
  }

  private async finish(pending: PendingWorkspaceDeparture, sessions: SessionEntry[]): Promise<void> {
    const credential = await this.ports.store.getWorkspaceCredential(pending.workspaceId)
    if (!credential || (await this.ports.profile()).identity.personId !== pending.personId) return
    if (!pending.delivered) {
      const { workspaceId, departure, blobs } = pending
      const control = meshRustRuntime().state.encodeWorkspaceSet([{ id: workspaceId, bytes: "",
        mesh: { departureDelivery: { departure, blobs } } }])
      const chunks = blobs.reduce((count, descriptor) => count + Math.ceil(descriptor.size / BLOB_CHUNK_BYTES), 0)
      await Promise.any(sessions.map(async session => {
        await this.ports.flushPeer(workspaceId, session.endpoint)
        await publishConfirmedWorkspace(session.connection, credential.transportSecret, control, 12_000 + 2_000 * chunks)
      })).catch((error: AggregateError) => { throw error.errors[0] ?? error })
      await updatePendingWorkspaceDeparture(pending.workspaceId, pending.personId, { delivered: true })
    }
    const current = await this.ports.store.getWorkspaceCredential(pending.workspaceId)
    if (!current || (await this.ports.profile()).identity.personId !== pending.personId) return
    await this.ports.commit(current, pending.departure)
    await this.ports.publish()
    await this.ports.close(pending.workspaceId)
    await defaultStorage.completeWorkspaceDepartureDelivery(pending.workspaceId, pending.personId)
    await this.ports.notify()
  }
}
