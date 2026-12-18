import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import { withWorkspaceMutation } from "../../workspaceMutation"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { meshTrace } from "../../diagnostics/meshTrace"
import type { LocalProfile } from "../../domain/identity"
import { workspaceSuccessionActions } from "./workspaceSuccessionActions"

/** Operate on the SDK runtimes that own admitted routes and checkpoint delivery. */
export function workspaceLiveOperations(runtimes: ReadonlyMap<string, BrowserWorkspaceRuntime<WorkspaceDocumentV2>>, assertActive: () => void,
  profile?: LocalProfile, refreshHandshake?: (workspaceId: string, runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>) => Promise<void>) {
  const get = (workspaceId: string) => {
    const runtime = runtimes.get(workspaceId)
    if (!runtime) throw new Error(`No registered peer runtime for workspace ${workspaceId}`)
    return runtime
  }
  const guard = (workspaceId: string) => async () => { assertActive(); await assertPeerAuthorityCurrent(workspaceId) }
  async function deliverBoard(workspaceId: string) {
    const runtime = get(workspaceId)
    await guard(workspaceId)()
    const endpoints = await runtime.peerEndpoints()
    meshTrace("peer.runtime.deliver", { workspaceId, peerCount: endpoints.length })
    await Promise.all(endpoints.map(endpoint => runtime.flushPeer(endpoint)))
  }
  async function updateMemberAccess(workspaceId: string, personId: string, promote: boolean) {
    const runtime = get(workspaceId), ensureCurrent = guard(workspaceId)
    if (!profile || !personId || profile.identity.personId === personId) throw new Error("Workspace member is invalid")
    return changeMemberAccess(runtime, profile, workspaceId, personId, promote, ensureCurrent, assertActive)
  }
  return {
    deliverBoard,
    ...(profile ? workspaceSuccessionActions(runtimes, profile, assertActive, refreshHandshake) : {}),
    renewPersonAccess: (workspaceId: string, personId: string) => updateMemberAccess(workspaceId, personId, false),
    promotePerson: (workspaceId: string, personId: string) => updateMemberAccess(workspaceId, personId, true),
    async transferOwnership(workspaceId: string, personId: string) {
      const runtime = get(workspaceId)
      if (!profile || !refreshHandshake || !personId || profile.identity.personId === personId) throw new Error("Workspace ownership recipient is invalid")
      await guard(workspaceId)()
      const targets = await ownershipTargets(runtime, personId)
      let proposal = await runtime.ownershipProposal()
      if (proposal && proposal.transfer.payload.toOwnerPersonId !== personId) throw new Error("Another workspace ownership transfer is pending")
      if (!proposal) {
        await Promise.all(targets.map(target => runtime.pullPeer(target.endpoint)))
        const { peerStore } = await import("./peerStore")
        const { createOwnershipProposal } = await import("./workspaceOwnershipScope")
        const { readWorkspaceAdmission } = await import("../../storageJournal")
        const credential = await peerStore.getWorkspaceCredential(workspaceId)
        const admission = await readWorkspaceAdmission(workspaceId)
        if (!credential || !admission?.heads.length) throw new Error("Workspace ownership authority is unavailable")
        const target = targets[0]!.member
        proposal = await createOwnershipProposal(profile, workspaceId, { payload: target.advertisement.payload,
          publicKey: target.publicKey, certificates: target.certificates }, credential, peerStore, admission.heads)
        await guard(workspaceId)()
        await runtime.recordOwnershipProposal(proposal)
      }
      const deliveries = await Promise.allSettled(targets.map(async target => ({ endpoint: target.endpoint,
        receipt: await runtime.deliverOwnership(target.endpoint, proposal!) })))
      if (!deliveries.some(result => result.status === "fulfilled")) throw new Error("Workspace ownership receipt is unavailable; retry the same recipient")
      const { commitWorkspaceOwnership } = await import("./workspaceOwnershipCommit")
      await commitWorkspaceOwnership({ workspaceId, source: profile.identity.personId, profile, proposal, assertActive, ensureCurrent: guard(workspaceId) })
      await refreshHandshake(workspaceId, runtime)
      for (const delivery of deliveries) {
        if (delivery.status !== "fulfilled") continue
        await runtime.dispatch({ type: "peerRoute", endpoint: delivery.value.endpoint, handshake: delivery.value.receipt.handshake }, { project: false })
        await runtime.pullPeer(delivery.value.endpoint)
      }
    },
    async leaveWorkspace(workspaceId: string, keepCopy = true) {
      const runtime = get(workspaceId)
      if (!profile) throw new Error("Workspace departure identity is unavailable")
      const { resumePendingWorkspaceAuthority } = await import("./workspaceOwnerRevocation")
      await resumePendingWorkspaceAuthority(workspaceId, profile, assertActive)
      let departure = await runtime.departure()
      if (!departure) {
        const event = await prepareDeparture(workspaceId, profile, assertActive)
        await runtime.dispatch(event, { project: false })
        departure = await runtime.departure()
      }
      if (!departure) throw new Error("Workspace departure was not retained")
      // The live runtime keeps draining the durable queue after a local removal.
      if (departure.state === "completed" || !keepCopy) return
      await deliverDeparture(runtime)
    },
    async deliverAll() { await Promise.all([...runtimes.keys()].map(deliverBoard)) },
    async deliverChat(workspaceId: string) {
      await guard(workspaceId)()
      await get(workspaceId).dispatch({ type: "peerPayloadChanged" }, { project: false })
    },
    async readArchiveObject(workspaceId: string, baselineId: string, objectId: string, ensureCurrent: () => Promise<void>) {
      const { requestPeerArchiveObject } = await import("@meta-uber/mesh-workspace")
      return runtimes.get(workspaceId)?.readPeerArchive(requestPeerArchiveObject(baselineId, objectId), ensureCurrent)
    },
    async readBlob(workspaceId: string, descriptor: BlobDescriptor) {
      const runtime = get(workspaceId), ensureCurrent = guard(workspaceId)
      await ensureCurrent()
      return { source: runtime.readPeerBlobRange(descriptor, 0, descriptor.size, ensureCurrent), assertActive, ensureCurrent }
    },
  }
}

type Runtime = BrowserWorkspaceRuntime<WorkspaceDocumentV2>
type Member = { person: string; device: string }

function memberDevices(members: Member[], personId: string) {
  return [...new Set(members.filter(member => member.person === personId).map(member => member.device))]
}

async function memberAccessPlan(runtime: Runtime, grants: Awaited<ReturnType<Runtime["admittedMemberGrants"]>>,
  updates: Awaited<ReturnType<Runtime["grantUpdates"]>>, devices: string[], promote: boolean) {
  const candidates = [...grants, ...updates.map(update => update.grant)]
  const epoch = Math.max(0, ...candidates.map(grant => grant.payload.accessEpoch ?? 1))
  const latest = candidates.filter(grant => (grant.payload.accessEpoch ?? 1) === epoch)
  const { canonicalizeJson } = await import("../../domain/identity")
  if (!latest.length || new Set(latest.map(canonicalizeJson)).size !== 1) throw new Error("Workspace member access is unavailable or conflicting")
  const current = latest[0]!
  if (current.payload.role !== "visitor" && current.payload.role !== "editor") throw new Error("Workspace member role cannot be updated")
  const role = promote ? "editor" : current.payload.role
  const last = updates.findLast(update => canonicalizeJson(update.grant) === canonicalizeJson(current))
  const pending = last && last.grant.payload.role === role && await shouldRetryGrant(runtime, last, devices, promote) ? last : undefined
  return { pending, role, current } as const
}

async function changeMemberAccess(runtime: Runtime, profile: LocalProfile, workspaceId: string, personId: string, promote: boolean,
  ensureCurrent: () => Promise<void>, assertActive: () => void) {
  await ensureCurrent()
  const { admittedWorkspaceDevices } = await import("./workspaceOwnerRevocation")
  const [grants, members, updates] = await Promise.all([
    runtime.admittedMemberGrants(personId), admittedWorkspaceDevices(workspaceId, personId, profile, assertActive), runtime.grantUpdates(personId),
  ])
  await ensureCurrent()
  const plan = await memberAccessPlan(runtime, grants, updates, memberDevices(members, personId), promote)
  const { current, role } = plan
  let pending = plan.pending
  if (!pending) {
    if (promote && current.payload.role !== "visitor") throw new Error("Only visitors can be promoted")
    const accessEpoch = await runtime.nextInvitationEpoch()
    const { workspaceOwnerSigningContext } = await import("./workspaceOwnerSigning")
    const { createWorkspaceGrant } = await import("../../domain/proofs")
    const context = await workspaceOwnerSigningContext(profile, workspaceId, "workspace-grant", { personId, role, accessEpoch })
    await ensureCurrent()
    const grant = await createWorkspaceGrant(profile, workspaceId, personId, role, accessEpoch, context)
    await ensureCurrent()
    const updateId = crypto.randomUUID()
    await runtime.recordGrantUpdate(updateId, current, grant)
    pending = { updateId, previous: current, grant }
  } else {
    await runtime.dispatch({ type: "tickPeers" }, { project: false })
  }
  await ensureCurrent()
  const latestMembers = await admittedWorkspaceDevices(workspaceId, personId, profile, assertActive)
  const devices = memberDevices(latestMembers, personId)
  const receipts = await Promise.all(devices.map(device => runtime.grantUpdateDelivery(pending!.updateId, device)))
  if (receipts.some(receipt => receipt.confirmed)) {
    const { defaultProofStore } = await import("../../domain/proofs")
    const { automation, ...payload } = pending.grant.payload
    if (automation !== undefined) throw new Error("Member grant has an invalid automation scope")
    await defaultProofStore.putGrant(payload.grantId, { ...pending.grant, payload })
    await ensureCurrent()
  }
  return { pending: !devices.length || receipts.some(receipt => !receipt.confirmed) }
}

async function ownershipTargets(runtime: Runtime, personId: string) {
  const endpoints = await runtime.peerEndpoints()
  const probes = await Promise.allSettled(endpoints.map(async endpoint => ({ endpoint, peer: await runtime.probePeer(endpoint) })))
  const targets = probes.flatMap(result => result.status === "fulfilled" && result.value.peer.person === personId && result.value.peer.member
    ? [{ endpoint: result.value.endpoint, member: result.value.peer.member }] : [])
  if (!targets.length) throw new Error("The ownership recipient is unavailable")
  const keys = new Set(targets.map(target => target.member.publicKey))
  if (keys.size !== 1) throw new Error("The ownership recipient identity is ambiguous")
  return targets
}

async function prepareDeparture(workspaceId: string, profile: LocalProfile, assertActive: () => void) {
  const { peerStore } = await import("./peerStore")
  const { meshRecordSigning } = await import("./meshRecordSigning")
  const { createWorkspaceDeparture } = await import("@meta-uber/mesh-workspace")
  const { readStoredWorkspaceFiles } = await import("../../runtime/workspaceDocumentWorkerClient")
  assertActive()
  const files = await readStoredWorkspaceFiles(workspaceId)
  if (!files) throw new Error("Workspace departure frontier is unavailable")
  // Pin the exact signing revision while attachment ACKs advance the same checkpoint.
  // File inspection and SDK dispatch run outside this non-reentrant lock.
  return withWorkspaceMutation(workspaceId, async () => {
    assertActive()
    await assertPeerAuthorityCurrent(workspaceId, files.heads)
    const credential = await peerStore.getWorkspaceCredential(workspaceId)
    if (!credential) throw new Error("Workspace departure credential is unavailable")
    const epoch = (credential.localGrant as { payload?: { accessEpoch?: number } } | undefined)?.payload?.accessEpoch ?? 1
    const signing = await meshRecordSigning(profile, credential, { kind: "departure" }, peerStore)
    const evidence = await createWorkspaceDeparture(profile, workspaceId, epoch, files.heads, [], signing)
    assertActive()
    return { type: "beginDeparture", record: evidence.record, signer: evidence.authority, blobs: files.files } as const
  })
}

async function deliverDeparture(runtime: Runtime) {
  const endpoints = await runtime.peerEndpoints()
  const deliveries = await Promise.allSettled(endpoints.map(endpoint => runtime.flushPeer(endpoint)))
  const failures = deliveries.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result): unknown => result.reason)
  let completed
  try { completed = (await runtime.departure())?.state === "completed" }
  catch (error) { throw failures[0] ?? error }
  if (!completed) {
    const { isMeshDialNetworkFailure } = await import("@meta-uber/mesh-runtime")
    const denied = failures.find(error => !isMeshDialNetworkFailure(error))
    if (denied) throw denied
    try { await runtime.syncMirror() } catch (error) {
      if (failures.length) throw failures[0]
      if (!deliveries.some(result => result.status === "fulfilled")) throw error
    }
  }
  if ((await runtime.departure())?.state !== "completed") throw new Error("Workspace departure is waiting for a durable receipt")
}

async function shouldRetryGrant(runtime: Runtime, pending: Awaited<ReturnType<Runtime["grantUpdates"]>>[number],
  devices: string[], promote: boolean) {
  if (!devices.length) return true
  const receipts = await Promise.all(devices.map(device => runtime.grantUpdateDelivery(pending.updateId, device)))
  return receipts.some(receipt => !receipt.confirmed) ||
    (promote && pending.previous.payload.role === "visitor" && pending.grant.payload.role === "editor")
}
