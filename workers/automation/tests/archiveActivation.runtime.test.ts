import { expect, inject, it } from "vitest"
import { profileFromIdentitySeedForDevice } from "@meta-uber/mesh-identity"
import { AutomationReplica } from "../src/replica"
import { authenticateReplicaState, encryptReplicaValue } from "../src/replicaStateCipher"

const packet = inject("archiveActivationPacket")
it.skipIf(!packet)("activates signed Rusty archive, commits an edit and restores the sealed checkpoint", async () => {
  if (!packet?.initial.history || !("signedJson" in packet.initial.history)) throw new Error("Archive activation is unavailable")
  const worker = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(71), "Automation worker", new Uint8Array(32).fill(72))
  const persisted: string[] = []
  const persist = async (value: string) => { persisted.push(value) }
  const replica = await AutomationReplica.activate({ ...packet, persist }, worker)
  await replica.createLead("archive-activation-event", { company: "Archive", role: "Engineer", source: { origin: "website" } }, {})
  const state = JSON.parse(persisted.at(-1)!) as { history: { wire: { signedJson: string } } }
  expect(state.history.wire.signedJson).toBe(packet.initial.history.signedJson)
  const secret = "test-secret-with-at-least-thirty-two-bytes"
  const ciphertext = await encryptReplicaValue(secret, "archive-activation", "state", persisted.at(-1)!)
  const restored = await AutomationReplica.restore(await authenticateReplicaState(secret, "archive-activation", ciphertext), worker, persist)
  await expect(restored.createLead("archive-activation-event", { company: "Archive", role: "Engineer", source: { origin: "website" } }, {})).resolves.toMatchObject({ duplicate: true })
})
