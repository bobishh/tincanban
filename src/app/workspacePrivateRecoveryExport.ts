import type { LiveWorkspaceSync } from "./peer/workspaceSetLive"
import { identitySeedFromPrivateKey } from "@meta-uber/mesh-identity"
import { canonicalizeJson, fromBase64Url, toBase64Url } from "../domain/identity"
import type { LocalProfile } from "../domain/identity"
import type { useTincanban } from "../state"
import { recoveryMissingCount, type HistoryRecoveryEvidencePart } from "../recovery/historyRecoveryArchive"

const encoder = new TextEncoder()
function* parts(category: string, id: string, bytes: Uint8Array): Generator<HistoryRecoveryEvidencePart> {
  const size = 256 * 1024, partCount = Math.max(1, Math.ceil(bytes.length / size))
  for (let partIndex = 0; partIndex < partCount; partIndex++) yield { kind: "local-evidence-part", category, id, partIndex, partCount,
    data: toBase64Url(bytes.subarray(partIndex * size, (partIndex + 1) * size)) }
}

function assertRecoveryProfile(tincanban: ReturnType<typeof useTincanban>, profile: LocalProfile, workspaceId: string) {
  const current = tincanban.getCurrentProfile()
  if (!current || current.identity.personId !== profile.identity.personId || current.device.deviceId !== profile.device.deviceId ||
      current.certificate.signature !== profile.certificate.signature || tincanban.activeWorkspace.id !== workspaceId) {
    throw new Error("Identity or workspace changed during recovery export")
  }
}

/** Export exact SDK history and retained archive originals into an encrypted private file. */
export async function createWorkspacePrivateRecovery(tincanban: ReturnType<typeof useTincanban>, workspaceId: string, readPeer?: LiveWorkspaceSync["readArchiveObject"]) {
  const profile = tincanban.getCurrentProfile()
  if (!profile?.privateKeys.identityPrivateKey) throw new Error("This device cannot back up the identity root")
  const guard = () => { assertRecoveryProfile(tincanban, profile, workspaceId) }
  guard()
  const { openWorkspaceArchiveSource } = await import("./workspaceArchivedEngine")
  const source = await openWorkspaceArchiveSource(tincanban, workspaceId, readPeer)
  try {
    const { readWorkspaceRevisionRecord } = await import("../storageJournal")
    const { evaluateWorkspaceCheckpointInWorker } = await import("../runtime/workspaceEnginePolicy")
    const { localWorkspaceAdmissionAuthority } = await import("../runtime/changeAuthorization")
    const { peerStore } = await import("./peer/peerStore")
    const { createWorkspaceHistoryRecoveryEvidence } = await import("../recovery/workspaceHistoryRecoveryEvidence")
    const { createPeerHistoryRecoveryEvidence } = await import("../recovery/peerHistoryRecovery")
    const { createIdentityDeviceRecovery } = await import("./identity/identityDeviceRecovery")
    const { runHistoryRecoveryExportInWorker } = await import("../runtime/workspaceArchiveWorkerClient")
    const { inspectDocument } = await import("../runtime/workspaceDocumentWorkerClient")
    const { readWorkspaceArchiveAttachment } = await import("../recovery/workspaceArchiveAttachments")
    const revision = await readWorkspaceRevisionRecord(workspaceId)
    if (!revision?.workspaceEngine || !revision.projectionOwner || revision.recoveryPending) throw new Error("Workspace checkpoint is unavailable for recovery export")
    const checkpoint = revision.workspaceEngine
    const authority = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: revision.projectionOwner })
    if (authority.fingerprint !== checkpoint.authorityFingerprint) throw new Error("Workspace authority changed during recovery export")
    const [editor, review, storedAuthority, credential] = await Promise.all([
      evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditorEvidence" }),
      evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectReviewEvidence" }),
      peerStore.getWorkspaceAuthority(workspaceId), peerStore.getWorkspaceCredential(workspaceId),
    ])
    if (!editor.editorDocument || !editor.editorProofs || !review.reviewEvidence) throw new Error("Original workspace evidence is unavailable")
    const raw = review.reviewEvidence.rawDocument.length ? Uint8Array.from(review.reviewEvidence.rawDocument) : Uint8Array.from(editor.editorDocument)
    const records = editor.editorProofs.map(proof => ({ ...proof, ownerPublicKey: authority.authority.currentOwner.publicKey,
      ownerCertificates: authority.authority.currentOwner.certificates }))
    const control = { authorization: { version: 1, authority: authority.authority, records }, authority: storedAuthority, credential }
    const journal = await createWorkspaceHistoryRecoveryEvidence(workspaceId, guard, profile.identity.personId)
    const history = createPeerHistoryRecoveryEvidence(source.lineage.map(baseline => ({ workspaceId, baselineId: source.identity(baseline),
      signedJson: fromBase64Url(baseline.signed), read: source.read(source.identity(baseline)) })), source.ensureCurrent)
    const attachments = await inspectDocument({ kind: "mirror-attachments", workspaceId, bytes: Uint8Array.from(editor.editorDocument) })
    await source.ensureCurrent()
    const unavailable = new Set(attachments.unsupported.map(value => value.blobId))
    const identity = await createIdentityDeviceRecovery("better")
    const seed = await identitySeedFromPrivateKey(profile.privateKeys.identityPrivateKey, profile.identity.personId)
    try {
      async function* evidence(): AsyncGenerator<HistoryRecoveryEvidencePart> {
        yield* journal.evidence
        yield* parts("workspace-source", "raw", raw)
        yield* parts("workspace-control", "access", encoder.encode(canonicalizeJson(control)))
        yield* history.evidence
        for (const descriptor of attachments.replicable) {
          await source.ensureCurrent()
          const bytes = await readWorkspaceArchiveAttachment(descriptor)
          if (!bytes) { unavailable.add(descriptor.blobId); continue }
          yield* parts("attachment-metadata", descriptor.blobId, encoder.encode(canonicalizeJson({ descriptor })))
          yield* parts("attachment-bytes", descriptor.blobId, bytes)
        }
      }
      const { manifest, file } = await runHistoryRecoveryExportInWorker({ workspaceId, sources: [], ensureCurrent: source.ensureCurrent,
        evidence: evidence(), file: { identityRecovery: identity.file, seed }, download: async () => { throw new Error("Unexpected recovery archive source") },
        unavailableAttachments: () => [...unavailable], unavailablePeerObjects: history.missingObjects })
      await journal.assertUnchanged()
      await source.ensureCurrent()
      if (!file) throw new Error("Workspace recovery export did not produce a file")
      return { file, words: identity.recoveryKey, coverage: manifest.coverage, missingCount: recoveryMissingCount(manifest) }
    } finally { seed.fill(0) }
  } finally { source.dispose() }
}
