import { generateIdentityRecovery } from "@meta-uber/mesh-identity/recovery"
import { beforeEach, expect, it } from "vitest"
import { identitySeedFromPrivateKey, sealIdentitySeed, toBase64Url } from "@meta-uber/mesh-identity"
import { bootstrapIdentity, canonicalizeJson, resetIdentityStorageForTest, sha256Base64Url } from "../domain/identity"
import { createPersonalRoot } from "../domain/personalRoot"
import { certHashDefault } from "../domain/proofs"
import { createAuthorizedIdentityDeviceTransferFixture as createIdentityDeviceTransfer } from "../app/identity/identityAuthority.testSupport"
import { sealIdentityDeviceRecovery } from "../app/identity/identityDeviceRecoveryCodec"
import { exportHistoryRecoveryArchive, type HistoryRecoveryRecord } from "./historyRecoveryArchive"
import { buildArchiveLocators } from "@meta-uber/mesh-replication/history-archive-locators"
import { sealArchiveObject, type EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import { createHistoryRecoveryFileWriter, openHistoryRecoveryFile } from "./historyRecoveryFile"

beforeEach(() => resetIdentityStorageForTest())

async function fixture() {
  const profile = await bootstrapIdentity("History backup owner")
  const words = generateIdentityRecovery("better")
  const seed = await identitySeedFromPrivateKey(profile.privateKeys.identityPrivateKey!, profile.identity.personId)
  const recovery = await sealIdentitySeed(seed, profile.identity.personId, words, "better")
  const transfer = await createIdentityDeviceTransfer(createPersonalRoot(profile, await certHashDefault(profile.certificate)), [profile.certificate])
  const identityRecovery = await sealIdentityDeviceRecovery(transfer, recovery, seed)
  const workspaceId = "workspace-history-backup"
  const scope = { scopeId: "history-scope", keyEpoch: 3, key: new Uint8Array(32).fill(41) }
  const objects = new Map<string, EncryptedArchiveObject>()
  const root = await buildArchiveLocators(scope, { workspaceId, historyEpoch: 2, indexId: "archive-locators" }, [], {
    ensureCurrent: () => {},
    write: async (binding, bytes) => {
      const sealed = await sealArchiveObject(scope, binding, bytes)
      objects.set(sealed.ciphertextId, sealed.object)
      return sealed
    },
  })
  const source = { id: "source", workspaceId, scope, roots: [root],
    signedJson: new Uint8Array(200 * 1024).fill(0x61), authorityEvidence: { retained: "evidence".repeat(30_000) } }
  const archiveRecords: HistoryRecoveryRecord[] = []
  const evidenceBytes = new TextEncoder().encode("private retained local bytes")
  async function* evidence() {
    yield { kind: "local-evidence-part" as const, category: "raw-tail", id: "tail-1", partIndex: 0, partCount: 2,
      data: toBase64Url(evidenceBytes.slice(0, 12)) }
    yield { kind: "local-evidence-part" as const, category: "raw-tail", id: "tail-1", partIndex: 1, partCount: 2,
      data: toBase64Url(evidenceBytes.slice(12)) }
  }
  const manifest = await exportHistoryRecoveryArchive(workspaceId, [source], {
    ensureCurrent: () => {}, write: async record => { archiveRecords.push(record) },
    download: async (_source, id) => objects.get(id),
    evidence: evidence(),
  })
  return { words, seed, identityRecovery, workspaceId, archiveRecords, manifest, source, objects }
}

async function writeFile(f: Awaited<ReturnType<typeof fixture>>) {
  const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: new Uint8Array(f.seed) })
  for (const record of f.archiveRecords) await writer.write(record)
  return writer.finish()
}

it("Given guarded original archive objects, when the worker exports a private recovery file, then retain encrypted evidence and reject an authority change", async () => {
  const f = await fixture()
  const { runHistoryRecoveryExportInWorker } = await import("../runtime/workspaceArchiveWorkerClient")
  const parts = f.archiveRecords.filter(record => record.kind === "local-evidence-part")
  async function* evidence() { yield* parts }
  const input = { workspaceId: f.workspaceId, sources: [f.source], ensureCurrent: () => {}, evidence: evidence(),
    download: async (_source: typeof f.source, id: string) => f.objects.get(id),
    file: { identityRecovery: f.identityRecovery, seed: f.seed.slice() } }
  const result = await runHistoryRecoveryExportInWorker(input)
  expect(result.manifest).toEqual(f.manifest)
  expect(result.file).toBeInstanceOf(Blob)
  const opened = await openHistoryRecoveryFile(result.file!, f.words)
  expect(opened.records).toEqual(f.archiveRecords)
  let checks = 0
  await expect(runHistoryRecoveryExportInWorker({ ...input, evidence: evidence(), file: { ...input.file, seed: f.seed.slice() },
    ensureCurrent: () => { if (++checks > 2) throw new Error("Authority changed") } })).rejects.toThrow("Authority changed")
  f.seed.fill(0)
}, 30_000)

it("Given an archive retention sink, when the worker traverses original sources, then deliver exact records and completeness", async () => {
  const f = await fixture(), records: HistoryRecoveryRecord[] = []
  const { runHistoryRecoveryExportInWorker } = await import("../runtime/workspaceArchiveWorkerClient")
  async function* evidence() { yield* f.archiveRecords.filter(record => record.kind === "local-evidence-part") }
  const result = await runHistoryRecoveryExportInWorker({ workspaceId: f.workspaceId, sources: [f.source], ensureCurrent() {},
    download: async (_source, id) => f.objects.get(id), write: async record => { records.push(record) }, evidence: evidence() })
  expect(result.manifest).toEqual(f.manifest)
  expect(result.file).toBeUndefined()
  expect(records).toEqual(f.archiveRecords)
  f.seed.fill(0)
}, 30_000)

it("Given concurrent archive port requests, when replies arrive in reverse order, then resolve each caller with its own response", async () => {
  const { createHistoryRecoveryPort } = await import("./peerHistoryArchiveOperation")
  const { port1, port2 } = new MessageChannel()
  const request = createHistoryRecoveryPort(port1)
  const requests: Array<{ requestId: number }> = []
  port2.onmessage = ({ data }: MessageEvent<{ requestId: number }>) => {
    requests.push(data)
    if (requests.length === 2) {
      port2.postMessage({ requestId: requests[1]!.requestId, value: "second" })
      port2.postMessage({ requestId: requests[0]!.requestId, value: "first" })
    }
  }
  try {
    await expect(Promise.all([request({ kind: "guard" }), request({ kind: "guard" })])).resolves.toEqual(["first", "second"])
  } finally { port1.close(); port2.close() }
})

it("Given an archive source returns an unclonable object, when exporting, then reject instead of hanging", async () => {
  const f = await fixture(), records: HistoryRecoveryRecord[] = []
  const { runHistoryRecoveryExportInWorker } = await import("../runtime/workspaceArchiveWorkerClient")
  await expect(runHistoryRecoveryExportInWorker({ workspaceId: f.workspaceId, sources: [f.source], ensureCurrent() {},
    download: async () => (() => {}) as never, write: async record => { records.push(record) } })).rejects.toThrow(/clone/i)
  f.seed.fill(0)
}, 10_000)

it("Given an exported history archive, when writing and opening its private recovery file, then stream encrypted parts and verify the final transcript before returning records", async () => {
  const f = await fixture(), blob = await writeFile(f)
  const serialized = await blob.text()
  expect(blob.size).toBeLessThan(1024 * 1024)
  expect(serialized).not.toContain(f.words)
  expect(serialized).not.toContain(toBase64Url(new Uint8Array(32).fill(41)))
  expect(serialized).not.toContain("private retained local bytes")
  expect(serialized).not.toContain("retained".repeat(20))
  expect(serialized.split("\n").length).toBeGreaterThan(f.archiveRecords.length + 1)
  const opened = await openHistoryRecoveryFile(blob, f.words)
  expect(opened.header.workspaceId).toBe(f.workspaceId)
  expect(opened.transfer.manifest.personId).toBe(f.identityRecovery.personId)
  expect(opened.records).toEqual(f.archiveRecords)
  expect(opened.records.at(-1)).toEqual(f.manifest)
  expect(f.manifest.evidencePartCount).toBe(2)
  f.seed.fill(0)
})

it("Given encrypted history fragments, when words, bytes, final manifest or row ordering change, then reject before returning decrypted records", async () => {
  const f = await fixture(), blob = await writeFile(f), lines = (await blob.text()).trimEnd().split("\n")
  await expect(openHistoryRecoveryFile(blob, generateIdentityRecovery("better"))).rejects.toThrow()
  const changed = JSON.parse(lines[1]!) as Record<string, unknown>
  const object = changed.object as Record<string, unknown>
  const ciphertext = String(object.ciphertext)
  object.ciphertext = `${ciphertext[0] === "A" ? "B" : "A"}${ciphertext.slice(1)}`
  const tampered = new Blob([[lines[0]!, canonicalizeJson(changed), ...lines.slice(2), ""].join("\n")])
  await expect(openHistoryRecoveryFile(tampered, f.words)).rejects.toThrow(/authentication|integrity|transcript/i)
  await expect(openHistoryRecoveryFile(new Blob([lines.slice(0, -2).join("\n"), ""]), f.words)).rejects.toThrow(/manifest|truncated|incomplete/i)
  await expect(openHistoryRecoveryFile(new Blob([await blob.arrayBuffer(), "{}\n"]), f.words)).rejects.toThrow(/trailing|manifest|row/i)
  f.seed.fill(0)
})

it("Given a seed from another identity, when creating the stream writer, then reject before emitting a recovery header", async () => {
  const f = await fixture(), otherSeed = crypto.getRandomValues(new Uint8Array(32))
  await expect(createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: otherSeed })).rejects.toThrow(/identity|root/i)
  f.seed.fill(0); otherSeed.fill(0)
})

it("Given an incomplete archive transcript, when finishing the file, then require the encrypted final manifest", async () => {
  const f = await fixture(), writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: new Uint8Array(f.seed) })
  for (const record of f.archiveRecords.slice(0, -1)) await writer.write(record)
  await expect(writer.finish()).rejects.toThrow(/final manifest|completion/i)
  f.seed.fill(0)
})

it("Given attachment bytes absent from the recovery source, when authenticating the manifest, then require canonical missing IDs and incomplete coverage", async () => {
  const f = await fixture()
  const manifest = structuredClone(f.manifest) as typeof f.manifest & { missingAttachmentIds?: string[] }
  manifest.missingAttachmentIds = [`blake3:${"a".repeat(64)}`]
  const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: new Uint8Array(f.seed) })
  for (const record of f.archiveRecords.slice(0, -1)) await writer.write(record)
  await expect(writer.write(manifest)).rejects.toThrow(/manifest|coverage/i)
  manifest.coverage = "incomplete"
  manifest.missingAttachmentIds = [`blake3:${"a".repeat(64)}`, `blake3:${"b".repeat(64)}`]
  const accepted = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: new Uint8Array(f.seed) })
  for (const record of f.archiveRecords.slice(0, -1)) await accepted.write(record)
  await accepted.write(manifest)
  const opened = await openHistoryRecoveryFile(await accepted.finish(), f.words)
  expect((opened.records.at(-1) as typeof manifest).missingAttachmentIds).toEqual(manifest.missingAttachmentIds)
  f.seed.fill(0)
})

it("Given retained archive sources from rotated key epochs, when writing and opening, then bind each ciphertext to an available epoch in its scope", async () => {
  const f = await fixture()
  const source = f.archiveRecords.find(record => record.kind === "archive-source")!
  const additional = { ...structuredClone(source), id: "older-epoch-source", keyEpoch: 2 }
  const records = [...f.archiveRecords.slice(0, -1), additional]
  let transcript = await sha256Base64Url(new TextEncoder().encode("tincanban/history-recovery/v1"))
  for (const record of records) {
    const rowDigest = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(record)))
    transcript = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson([transcript, rowDigest])))
  }
  const manifest = { ...f.manifest, sourceCount: f.manifest.sourceCount + 1, transcriptDigest: transcript }
  const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId,
    identityRecovery: f.identityRecovery, seed: new Uint8Array(f.seed) })
  for (const record of records) await writer.write(record)
  await writer.write(manifest)
  const opened = await openHistoryRecoveryFile(await writer.finish(), f.words)
  expect(opened.records).toContainEqual(additional)
  expect(opened.records.at(-1)).toEqual(manifest)
  f.seed.fill(0)
})

it("Given missing peer plaintext history, when writing and reopening the private file, then retain exact missing pairs and incomplete coverage", async () => {
  const f = await fixture()
  const pair = { baselineId: await sha256Base64Url(new TextEncoder().encode("peer-basis")),
    objectId: await sha256Base64Url(new TextEncoder().encode("peer-original")) }
  const manifest = { ...f.manifest, coverage: "incomplete" as const, missingPeerObjects: [pair] }
  const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId, identityRecovery: f.identityRecovery, seed: f.seed })
  for (const record of f.archiveRecords.slice(0, -1)) await writer.write(record)
  await writer.write(manifest)
  const opened = await openHistoryRecoveryFile(await writer.finish(), f.words)
  expect(opened.records.at(-1)).toEqual(manifest)
  f.seed.fill(0)
})

it("Given malformed, duplicate, unsorted or explicitly empty missing-peer coverage, when writing a manifest, then refuse its completion", async () => {
  const f = await fixture(), baselineId = "A".repeat(43)
  const lower = { baselineId, objectId: "A".repeat(43) }, upper = { baselineId, objectId: "E".repeat(43) }
  const invalid = [[], [lower, lower], [upper, lower], [{ baselineId, objectId: "invalid" }],
    [{ ...lower, extra: true }], Array(4097).fill(lower)]
  for (const missingPeerObjects of invalid) {
    const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId, identityRecovery: f.identityRecovery, seed: f.seed })
    for (const record of f.archiveRecords.slice(0, -1)) await writer.write(record)
    await expect(writer.write({ ...f.manifest, coverage: "incomplete", missingPeerObjects } as never)).rejects.toThrow(/peer|manifest|coverage/i)
  }
  const writer = await createHistoryRecoveryFileWriter({ workspaceId: f.workspaceId, identityRecovery: f.identityRecovery, seed: f.seed })
  for (const record of f.archiveRecords.slice(0, -1)) await writer.write(record)
  await expect(writer.write({ ...f.manifest, missingPeerObjects: [lower] })).rejects.toThrow(/manifest|coverage/i)
  f.seed.fill(0)
})
