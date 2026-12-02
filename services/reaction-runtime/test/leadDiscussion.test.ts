import assert from "node:assert/strict";
import { test } from "node:test";
import { profileFromIdentitySeedForDevice, signEnvelope } from "@meta-uber/mesh-identity";
import { initSync } from "@meta-uber/mesh-transport/wasm";
import policy from "../../../vendor/meta-mesh/packages/mesh-transport/wasm/policy/meta_mesh_policy_bg.wasm";
import { verifyChatRecordSignature } from "../../../src/chat/recordSignature";
import { ownerLeadComments } from "../../../workers/automation/src/leadDiscussion";

initSync({ module: policy });

test("Given card discussions, only a verified owner comment for a current Lead can start an application", async () => {
  const profile = () => profileFromIdentitySeedForDevice(crypto.getRandomValues(new Uint8Array(32)), "Test owner", crypto.getRandomValues(new Uint8Array(32)));
  const [owner, other] = await Promise.all([profile(), profile()]);
  const boardId = "job-board";
  const scope = `${owner.identity.personId}:${boardId}`;

  async function comment(author: typeof owner, itemId: string, { room = scope, board = boardId } = {}) {
    const { personId, publicKey } = author.identity;
    const { deviceId } = author.device;
    const context = { references: [{ workspaceScope: room, boardId: board, itemId }], mentions: [] };
    const payload = { kind: "chat-message", version: 2, workspaceId: room, personId, deviceId,
      id: `${deviceId}:${crypto.randomUUID()}`, createdAt: new Date().toISOString(), text: "Private comment text", revision: 0, context };
    return { signed: await signEnvelope(author.privateKeys.devicePrivateKey, payload, deviceId), publicKey,
      certificates: [author.certificate], authority: { publicKey: owner.identity.publicKey, certificates: [owner.certificate] } };
  }

  const [genuine, foreignAuthor, foreignRoom, otherBoard, applied, forged, revoked] = await Promise.all([
    comment(owner, "lead"), comment(other, "different-lead"), comment(owner, "different-lead", { room: "elsewhere" }),
    comment(owner, "different-lead", { board: "other-board" }), comment(owner, "already-applied"), comment(other, "different-lead"),
    comment(owner, "different-lead"),
  ]);
  forged.signed.payload.personId = owner.identity.personId;
  const messages = [foreignAuthor, foreignRoom, otherBoard, applied, forged, revoked, genuine, genuine];

  await verifyChatRecordSignature(genuine, scope);
  const checked: string[] = [];
  assert.deepEqual(await ownerLeadComments(messages, scope, boardId, owner.identity, new Set(["lead", "different-lead"]), record => {
    checked.push(record.signed.payload.id);
    if (record.signed.payload.id === revoked.signed.payload.id) throw new Error("Device access revoked");
  }), new Map([["lead", genuine.signed.payload.id]]));
  assert.deepEqual(checked, [revoked.signed.payload.id, genuine.signed.payload.id]);
});
