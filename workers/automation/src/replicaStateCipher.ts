import { decodeBlindBytes, encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica";

const encodeBytes = encodeBlindBytes;
const decodeBytes = decodeBlindBytes;

const authenticatedStates = new WeakMap<object, string>();
declare const authenticatedStateBrand: unique symbol;
export type AuthenticatedReplicaState = { readonly [authenticatedStateBrand]: true };

/** Only AES-GCM decryption under this integration's state AAD grants checkpoint trust. */
export async function authenticateReplicaState(secret: string, integrationId: string, ciphertext: string): Promise<AuthenticatedReplicaState> {
  const serialized = await decryptReplicaValue(secret, integrationId, "state", ciphertext);
  const token = Object.freeze({}) as AuthenticatedReplicaState;
  authenticatedStates.set(token, serialized);
  return token;
}

export function authenticatedReplicaBytes(state: AuthenticatedReplicaState): string {
  const serialized = authenticatedStates.get(state);
  if (serialized === undefined) throw new Error("Automation checkpoint requires authenticated durable storage");
  return serialized;
}

export async function encryptReplicaValue(secret: string, integrationId: string, kind: "packet" | "state" | `review-response:${string}` | `instance-response:${string}`, value: string): Promise<string> {
  const key = await replicaStorageKey(secret);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce,
    additionalData: new TextEncoder().encode(`TIN/automation-replica/v1/${integrationId}/${kind}`), tagLength: 128 },
  key, new TextEncoder().encode(value));
  return `${encodeBytes(nonce)}.${encodeBytes(new Uint8Array(ciphertext))}`;
}

export async function decryptReplicaValue(secret: string, integrationId: string, kind: "packet" | "state" | `review-response:${string}` | `instance-response:${string}`, value: string): Promise<string> {
  const [nonceValue, ciphertextValue, extra] = value.split(".");
  if (!nonceValue || !ciphertextValue || extra !== undefined) throw new Error("Stored automation replica is invalid");
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decodeBytes(nonceValue),
    additionalData: new TextEncoder().encode(`TIN/automation-replica/v1/${integrationId}/${kind}`), tagLength: 128 },
  await replicaStorageKey(secret), decodeBytes(ciphertextValue));
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}

/** Decode the existing encrypted participant state for read-only operator inventory tools. */
export function decryptParticipantReplicaState(secret: string, integrationId: string, value: string): Promise<string> {
  return decryptReplicaValue(secret, integrationId, "state", value);
}

async function replicaStorageKey(secret: string): Promise<CryptoKey> {
  if (new TextEncoder().encode(secret).byteLength < 32) throw new Error("Event storage secret must contain at least 32 bytes");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`TIN/event-key/v1/${secret}`));
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
