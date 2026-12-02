import { verifyChatRecordSignature, type ChatRecord } from "../../../src/chat/recordSignature";

export async function ownerLeadComments(messages: readonly unknown[], scope: string, boardId: string,
  owner: { personId: string; publicKey: string }, leads: ReadonlySet<string>,
  authorizeDevice: (record: ChatRecord) => void): Promise<Map<string, string>> {
  const comments = new Map<string, string>();
  for (const value of messages) {
    const record = value as Partial<ChatRecord> | null;
    const payload = record?.signed?.payload;
    if (!record || payload?.kind !== "chat-message" || payload.personId !== owner.personId || payload.workspaceId !== scope ||
        record.publicKey !== owner.publicKey || record.authority?.publicKey !== owner.publicKey || record.authority.grant ||
        !Array.isArray(payload.context?.references)) continue;

    const pending = payload.context.references.filter(anchor => anchor?.boardId === boardId &&
      anchor.workspaceScope === scope && leads.has(anchor.itemId) && !comments.has(anchor.itemId));
    if (!pending.length) continue;

    try { authorizeDevice(await verifyChatRecordSignature(record, scope)); }
    catch { continue; }
    for (const { itemId } of pending) comments.set(itemId, payload.id);
  }
  return comments;
}
