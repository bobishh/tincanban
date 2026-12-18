import { emptyEmployeeProfile, type EmployeeProfile } from "./jobPriority";
import { vacancyUrl } from "./vacancyIdentity";
import { ownerLeadComments } from "./leadDiscussion";
import { workspaceChatRoomId } from "../../../src/domain/workspaceChatRoom";
import * as Automerge from "@automerge/automerge/slim";
import type { Context } from "@opentelemetry/api";
import automergeWasm from "@automerge/automerge/automerge.wasm";
import wasmModule from "../../../src/vendor/browser-policy/tincanban_browser_policy_bg.wasm";
import { evaluateWorkspace, initSync, WasmStateCore } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
import { type IncomingAuthorizationBundle, type WorkspaceWriteAuthorityEvidence,
  mergeAttachmentLocators, parseAttachmentLocators,
  ownerHistorySnapshotRouting, parseOwnerHistorySnapshot, type AttachmentLocator, type WorkspaceHistorySnapshot,
  type OwnerHistorySnapshot, type WorkspaceChangeAuthorization } from "../../../src/product-replica";
import { issuerAtAdmittedEpoch } from "../../../src/product-replica/historicalAutomationAuthority";
import { executeOwnedCommand } from "../../../src/domain/commands";
import { canonicalizeJson, publicKeyId, sha256Base64Url, type SignedEnvelope } from "../../../src/domain/identityCrypto";
import type { LocalProfile } from "../../../src/domain/identity";
import { taskInboxes } from "../../../src/domain/automationTaskInbox";
import { assertAutomationScopeType, parseAutomationDefinition, type AutomationDefinition } from "../../../src/domain/automationContract";
import { verifyAutomationDefinition } from "../../../src/domain/automationDefinitionProof";
import { automationEntityId, automationLifecycle, type AutomationDesiredState } from "../../../src/domain/automationLifecycle";
import { parseAutomationApproval } from "../../../src/domain/automationApproval";
import { parseAutomationMeshConnection, type AutomationMeshConnection } from "../../../src/domain/automationMeshConnection";
import { BrowserWorkspaceRuntime, createLocatedWorkspaceArchiveReader, fetchWorkspaceHistoryBaselineEvidence,
  type VerifiedMirrorReceipt, type VerifiedPeerAck, type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace";
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote";
import { MeshBlobStore } from "@meta-uber/mesh-blob";
import { MemoryMeshStore } from "@meta-uber/mesh-browser-store";
import { isMeshNetworkFailure } from "@meta-uber/mesh-transport";
import { createLocalRootIdentityAuthorityView, emptyIdentityProfileState, signEnvelope } from "@meta-uber/mesh-identity";
import { parseAutomationMembershipScope, parseStandingAutomationGrantScope,
  type AutomationMembershipGrant, type AutomationMembershipScope,
  type StandingAutomationGrantScope, type StandingAutomationWorkspaceGrant } from "../../../src/product-replica/automationGrant";
import { publishRustyIdentityAuthorityView, readRustyIdentityAuthorityStatus } from "@meta-uber/mesh-replication/rusty-identity-authority";
import { createRustyAutomationCredentials, RustyAutomationAccessError,
  type RustyAutomationCredential } from "@meta-uber/mesh-replication/rusty-automation-credentials";
import { itemWorkflow, workflowColumnId } from "../../../src/domain/archive";
import { hasEntityKind, isItem, type AutomationGrantScope, type WorkspaceDocumentV2, type WorkspaceGrant } from "../../../src/domain/model";
import { downloadRustyObject as downloadBlindObject, inventoryRustyObjects as inventoryBlindObjects,
  uploadRustyObject as uploadBlindObject, decodeBlindBytes, encodeBlindBytes,
  type RustyReplicaAccess as BlindAccess, type RustyStorageReceipt as BlindReceipt, type BlindObject, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica";
import type { BlindReplicaConfig } from "../../../src/product-replica";
import { captureApplicationSource } from "./applicationSourceCapture";
import type { JobPageResult } from "./extraction";
import { emailNoteText, type ForwardedMail } from "./email";
import { readApplicationSourceData, type ApplicationSourceData } from "../../../src/domain/applicationSourceData";
import { parseApplicationBindingProof, verifyApplicationBinding, type ApplicationBindingExpected,
  type ApplicationBindingPayload, type ApplicationBindingProof } from "../../../src/domain/applicationBinding";
import { resolveSigningContext, signingEvidence, signWithContext } from "../../../src/domain/signingContext";
import { parseAutomationObservationProof, type AutomationObservationProof } from "../../../src/domain/automationProtocol";
import type { ApplicationReviewOption } from "../../../src/domain/applicationReviewData";
import { assertRetainsReplicaContentKeys, parseReplicaContentKeys } from "../../../src/domain/replicaContentKeys";
import { parseReplicaConfig } from "../../../src/domain/replicaConfig";
import { validateWorkerHistoryAuthority,
  type StoredWorkerHistoryBasis } from "./historyBaseline";
import { deliverPublicBoard } from "../../../src/public/publicDelivery";
import { automationPublicProjection } from "./publicBoardDelivery";
import { automationDiagnosticContext, automationPublicDeliveryHttp, automationTelemetry, recordAutomationException, withAutomationSpan } from "./telemetry";
import { authenticatedReplicaBytes, type AuthenticatedReplicaState } from "./replicaStateCipher";

initSync({ module: wasmModule });

let automergeReady: Promise<void> | undefined;

function initializeAutomerge(): Promise<void> {
  return (automergeReady ??= Automerge.initializeWasm(automergeWasm as unknown as Uint8Array));
}


const maximumSnapshotBytes = 16 * 1024 * 1024 - 16;


export class AutomationControlError extends Error {
  constructor(readonly state: "paused" | "deleted") { super(`Automation is ${state}`); }
}

export class AutomationAdmissionCheckpointUnavailable extends Error {
  constructor() { super("Automation admission checkpoint requires recovery"); }
}

class LegacyAutomationAccessError extends Error {
  constructor(message = "Automation grant has expired") { super(message); }
}

class MeshAutomationAccessError extends Error {
  constructor(readonly state: "unavailable" | "denied", cause?: unknown) {
    super(state === "denied" ? "Mesh automation access was revoked" : "Current Mesh workspace authority is unavailable", { cause });
  }
}

export function automationAccessFailure(error: unknown) {
  if (error instanceof LegacyAutomationAccessError) return "expired" as const;
  if (error instanceof RustyAutomationAccessError) return error.state;
  if (error instanceof MeshAutomationAccessError) return error.state;
}

export type AutomationFieldBindings = {
  company: string;
  role: string;
  jobUrl: string;
  notes?: string;
  sourceText?: string;
  roleType?: string;
  seniority?: string;
};

type JobBindings = {
  boardId: string;
  columns: AutomationGrantScope["columns"];
  fieldIds: AutomationFieldBindings;
};

export type AutomationReplicaBindings = JobBindings | {
  boardId: string;
  columns: { inbox: string };
  fieldIds: Record<string, never>;
};

export function isJobIntake(bindings: AutomationReplicaBindings): bindings is JobBindings {
  return !("inbox" in bindings.columns);
}

export type AutomationInitialSnapshot = {
  document: string;
  history?: WorkspaceHistorySnapshot;
  scopeAuthoritySnapshot?: unknown;
  authorization: IncomingAuthorizationBundle;
  chat?: unknown;
  attachments?: unknown;
};

export type ReplicaTransport = {
  fetch?: RustyFetch;
  inventory: typeof inventoryBlindObjects;
  download: typeof downloadBlindObject;
  upload: (access: BlindAccess, object: BlindObject, requestId?: string, observedSequence?: number, fetcher?: RustyFetch) => Promise<BlindReceipt>;
  publicDelivery?: typeof deliverPublicBoard;
  receiptVerified?: (receipt: BlindReceipt, object: BlindObject, requestId: string,
    includedEvents: Readonly<Record<string, { changeHash?: string }>>) => Promise<void>;
  mesh?: AutomationMeshPort;
  meshReceiptVerified?: (receipt: AutomationMeshReceipt, includedEvents: Readonly<Record<string, AppliedEvent>>) => Promise<void>;
};

type AutomationMeshReceipt = { kind: "mesh-workspace-delivery"; peerDeviceId: string; frameId: string };
export type AutomationMeshStore = {
  checkpoint: WorkspaceCheckpointStore;
  read(): Promise<Uint8Array>;
  baselineId?: string;
  applyProjection(document: Uint8Array, proofs: unknown[], authority: WorkspaceWriteAuthorityEvidence, history?: OwnerHistorySnapshot): Promise<void>;
  ensureCurrent(): void;
  readChat?(): Promise<unknown>;
  mergeChat?(chat: unknown): Promise<void>;
  onPeerAck?(ack: VerifiedPeerAck): Promise<void>;
};
type AutomationMeshPort = <T>(input: {
  workspaceId: string;
  connection: AutomationMeshConnection;
  authority: WorkspaceWriteAuthorityEvidence;
  profile: LocalProfile;
  grant: AutomationMembershipGrant;
  archiveAuthority?: unknown;
}, store: AutomationMeshStore, action: (peer: {
  authority: WorkspaceWriteAuthorityEvidence;
  publish(): Promise<void>;
}) => Promise<T>) => Promise<T>;

export type AutomationManagementInspector = {
  pull: (guard: () => Promise<void>) => Promise<void>;
  renew: (packet: ReplicaActivationPacket, origin: string, adoptLegacy: boolean) => Promise<AutomationReplica>;
  drainPending: (guard: () => Promise<void>) => Promise<void>;
  prepareHistory: (authority: unknown, guard: () => Promise<void>) => Promise<string[]>;
  activateHistory: (baselineId: string, sourceHeads: string[], guard: () => Promise<void>) => Promise<void>;
  rotateStorageCredentials: (nextBlind: BlindReplicaConfig, persist: (serialized: string) => Promise<void>,
    guard: () => void | Promise<void>) => Promise<AutomationManagementInspector>;
  historyBaselineId: () => string | undefined;
  assertOwner: (identity: WorkspaceWriteAuthorityEvidence["currentOwner"], deviceId: string) => void;
  describe: (origin: string, workspaceId: string, definitionId: string) => {
    workspaceId: string; boardId: string; definitionId: string | null; executorPersonId: string;
    grantId: string; expiresAt: number | null; serviceAccessVersion: 1; state: AutomationDesiredState; adoptionRequired: boolean;
    historyUsage: ActiveHistoryUsage & { archiveRequired: boolean };
    storage?: { origin: string; scopeId: string; keyEpoch: number; servicePublicKey: string;
      policyRevision: number };
  };
  serialize: () => string;
};

type AutomationExecutionGrant = WorkspaceGrant | StandingAutomationWorkspaceGrant | AutomationMembershipGrant;

function isStandingGrant(grant: AutomationExecutionGrant): grant is StandingAutomationWorkspaceGrant {
  const scope = grant.payload.automation;
  return Boolean(scope && "service" in scope);
}

function isMembershipGrant(grant: AutomationExecutionGrant): grant is AutomationMembershipGrant {
  const scope = grant.payload.automation;
  return Boolean(scope && "membership" in scope);
}

export function automationGrantExpiry(grant: AutomationExecutionGrant): number | null {
  const scope = grant.payload.automation;
  return scope && "expiresAt" in scope ? scope.expiresAt : null;
}

function assertLegacyGrantCurrent(grant: AutomationExecutionGrant): void {
  const expiresAt = automationGrantExpiry(grant);
  if (expiresAt !== null && Date.now() >= expiresAt) {
    throw new LegacyAutomationAccessError();
  }
}

export type AutomationActivationPacket = {
  version: 1 | 2;
  definition?: SignedEnvelope<AutomationDefinition>;
  workspaceId: string;
  blind: BlindReplicaConfig;
  mesh?: AutomationMeshConnection;
  grant: AutomationExecutionGrant;
  bindings: AutomationReplicaBindings;
  initial: AutomationInitialSnapshot;
  /** The caller awaits this callback before any outbound network upload. */
  persist?: (serialized: string) => Promise<void>;
  /** Injectable only for local acceptance tests. Receipt validation remains in this adapter. */
  transport?: ReplicaTransport;
};

type ReplicaActivationPacket = AutomationActivationPacket | (Omit<AutomationActivationPacket, "blind" | "grant" | "mesh"> & {
  blind?: BlindReplicaConfig;
  grant: AutomationMembershipGrant;
  mesh: AutomationMeshConnection;
});

export type NormalizedLead = {
  company: string;
  role: string;
  jobUrl?: string;
  message?: string;
  contact?: string;
  roleType?: string;
  seniority?: string;
  sourceText?: string;
  receivedAt?: string;
  messageIds?: string[];
  source?: { origin: "website" | "email"; page?: JobPageResult };
};

export type ExpectedWorkflow = { columnId: string; changedAt?: string };

export type AutomationCandidate = {
  cardId: string;
  title?: string;
  company: string;
  role: string;
  jobUrl?: string;
  columnId: string;
  workflow?: { columnId: string; changedAt: string };
  archived?: boolean;
  messageIds?: string[];
  sources?: ApplicationSourceData[];
};

type AppliedEvent = ({ kind: "task"; cardId: string; digest: string } | { kind: "lead"; cardId: string; existing?: boolean } | { kind: "move"; cardId: string; columnId: string }
  | { kind: "note"; cardId: string }) & { changeHash?: string; messageIds?: string[] };
type ActiveHistoryUsage = { baselineId: string | null; admittedChanges: number; encodedBytes: number };
const activeHistoryChangeLimit = 512;
const activeHistoryByteLimit = 4 * 1024 * 1024;
const pendingReviewMessage = "Automation workspace contains changes awaiting review";
function historyBudgetExceeded(usage: ActiveHistoryUsage): boolean {
  return usage.admittedChanges >= activeHistoryChangeLimit || usage.encodedBytes >= activeHistoryByteLimit;
}
function historyBaselineId(wire: WorkspaceHistorySnapshot): string {
  return ownerHistorySnapshotRouting(wire).baselineId;
}
function parseActiveHistoryUsage(value: unknown, baselineId: string | null): ActiveHistoryUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || !["baselineId", "admittedChanges", "encodedBytes"].every(key => Object.hasOwn(row, key)) ||
      row.baselineId !== baselineId || !(row.baselineId === null || typeof row.baselineId === "string" && /^[A-Za-z0-9_-]{43}$/.test(row.baselineId)) ||
      !Number.isSafeInteger(row.admittedChanges) || (row.admittedChanges as number) < 0 || (row.admittedChanges as number) > activeHistoryChangeLimit ||
      !Number.isSafeInteger(row.encodedBytes) || (row.encodedBytes as number) < 0 || (row.encodedBytes as number) > activeHistoryByteLimit) return undefined;
  return { baselineId, admittedChanges: row.admittedChanges as number, encodedBytes: row.encodedBytes as number };
}
type OpaqueChatBatch = { version: 1 | 2; capabilities?: string[]; upgradeRequired?: boolean; messages: unknown[]; profiles: unknown[]; typing: unknown[] };
type SerializedReplica = {
  version: 6;
  history?: StoredWorkerHistoryBasis;
  historyUsage?: ActiveHistoryUsage;
  scopeAuthoritySnapshot?: unknown;
  workspaceId: string;
  blind?: BlindReplicaConfig;
  mesh?: AutomationMeshConnection;
  workspaceCheckpoint?: { revision: string; bytes: string; configuration?: string };
  retainedStorage?: true;
  grant: AutomationExecutionGrant;
  definition?: SignedEnvelope<AutomationDefinition>;
  tombstoned?: true;
  bindings: AutomationReplicaBindings;
  authority: WorkspaceWriteAuthorityEvidence;
  rawDocument: string;
  authorizations: WorkspaceChangeAuthorization[];
  chat: OpaqueChatBatch | null;
  attachments?: AttachmentLocator[];
  contentRevision?: string;
  applied: Record<string, AppliedEvent>;
  pendingDelivery?: Array<VerifiedMirrorReceipt & { applied: Record<string, AppliedEvent> }>;
  pendingPeerDelivery?: Array<{ receipt: AutomationMeshReceipt; applied: Record<string, AppliedEvent> }>;
  publicDelivery?: { pending: boolean; sourceHeads: string[]; error?: string };
};
const defaultTransport: ReplicaTransport = {
  publicDelivery: input => deliverPublicBoard({ ...input, client: "automation", http: automationPublicDeliveryHttp }),
  inventory: (access, after, fetcher = automationPublicDeliveryHttp.request) => inventoryBlindObjects({ ...access, client: "automation", clientBuild: undefined }, after, fetcher),
  download: (access, id, fetcher = automationPublicDeliveryHttp.request) => downloadBlindObject({ ...access, client: "automation", clientBuild: undefined }, id, fetcher),
  upload: (access, object, requestId = crypto.randomUUID(), observedSequence, fetcher = automationPublicDeliveryHttp.request) =>
    uploadBlindObject({ ...access, client: "automation", clientBuild: undefined }, object, requestId, observedSequence, fetcher),
};

/** Hosts may journal a storage acknowledgement only after the shared verifier accepts it. */
export function observeReplicaReceipts(observer: NonNullable<ReplicaTransport["receiptVerified"]>): ReplicaTransport {
  return { ...defaultTransport, receiptVerified: observer };
}

/** Owner-approved, bounded Automerge writer for one existing workspace. */
export class AutomationReplica {
  private publicDelivery?: SerializedReplica["publicDelivery"];
  private history?: StoredWorkerHistoryBasis;
  private historyUsage: ActiveHistoryUsage = { baselineId: null, admittedChanges: 0, encodedBytes: 0 };
  private scopeAuthoritySnapshot?: unknown;
  private rawDocument: string;
  private authorizations: WorkspaceChangeAuthorization[];
  private chat: OpaqueChatBatch | null;
  private attachments: AttachmentLocator[];
  private contentRevision: string;
  private applied: Record<string, AppliedEvent>;
  private definition?: SignedEnvelope<AutomationDefinition>;
  private tombstoned: boolean;
  private running: Promise<unknown> = Promise.resolve();
  private deviceAccessCache = new Map<string, { raw: string; authority: WorkspaceWriteAuthorityEvidence;
    grant: AutomationExecutionGrant | undefined; credential?: RustyAutomationCredential; checkedAt: number; role: ReturnType<typeof WasmStateCore.decideWorkspaceAccess> }>();
  private admittedControl?: { raw: string; origin: string; state: AutomationDesiredState; heads: string[] };
  private serviceClient?: Promise<ReturnType<typeof createRustyAutomationCredentials>>;
  private serviceCredential?: RustyAutomationCredential;
  private mesh?: AutomationMeshConnection;
  private workspaceCheckpoint?: SerializedReplica["workspaceCheckpoint"];
  private pendingDelivery: NonNullable<SerializedReplica["pendingDelivery"]> = [];
  private pendingPeerDelivery: NonNullable<SerializedReplica["pendingPeerDelivery"]> = [];
  private retainedStorage = false;
  private readonly storageConfig?: BlindReplicaConfig;

  private constructor(
    private readonly profile: LocalProfile,
    private readonly workspaceId: string,
    blind: BlindReplicaConfig | undefined,
    private readonly grant: AutomationExecutionGrant,
    private readonly bindings: AutomationReplicaBindings,
    private authority: WorkspaceWriteAuthorityEvidence,
    private readonly persistHook?: (serialized: string) => Promise<void>,
    private readonly transport: ReplicaTransport = defaultTransport,
    serialized?: SerializedReplica,
    initialChat: OpaqueChatBatch | null = null,
  ) {
    this.storageConfig = structuredClone(blind);
    this.mesh = serialized?.mesh ? parseAutomationMeshConnection(serialized.mesh) : undefined;
    this.workspaceCheckpoint = serialized?.workspaceCheckpoint;
    this.pendingDelivery = structuredClone(serialized?.pendingDelivery ?? []);
    this.pendingPeerDelivery = structuredClone(serialized?.pendingPeerDelivery ?? []);
    this.retainedStorage = serialized?.retainedStorage === true;
    this.grant = structuredClone(grant);
    this.bindings = structuredClone(bindings);
    this.authority = structuredClone(authority);
    this.profile = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    this.rawDocument = serialized?.rawDocument ?? "";
    this.history = structuredClone(serialized?.history);
    const baselineId = this.history?.wire ? historyBaselineId(this.history.wire) : null;
    if (serialized) this.historyUsage = parseActiveHistoryUsage(serialized.historyUsage, baselineId)!;
    this.scopeAuthoritySnapshot = structuredClone(serialized?.scopeAuthoritySnapshot);
    this.authorizations = structuredClone(serialized?.authorizations ?? []);
    this.chat = structuredClone(serialized ? parseOpaqueChat(serialized.chat) : initialChat);
    this.attachments = parseAttachmentLocators(serialized?.attachments);
    this.contentRevision = serialized?.contentRevision ?? crypto.randomUUID();
    if (!/^[0-9a-f-]{36}$/i.test(this.contentRevision)) throw new Error("Invalid replica content revision");
    this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, serialized?.applied ?? {});
    this.definition = serialized?.definition;
    this.tombstoned = serialized?.tombstoned === true;
    this.publicDelivery = structuredClone(serialized?.publicDelivery);
  }

  static async activate(packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin?: string): Promise<AutomationReplica> {
    return AutomationReplica.activatePacket(packet, profile, expectedOrigin);
  }

  private static async activatePacket(packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin: string | undefined,
    retained?: { prior: SerializedReplica; storage: boolean }): Promise<AutomationReplica> {
    await initializeAutomerge();
    if (!packet.persist) throw new Error("Automation activation requires durable replica persistence");
    const sourceBytes = decodeBlindBytes(packet.initial.document);
    if (sourceBytes.length > maximumSnapshotBytes) throw new Error("Initial workspace snapshot exceeds the size limit");
    const authorityFromAdmission = await validateActivation(packet, profile);
    const replica = new AutomationReplica(profile, packet.workspaceId, packet.blind, packet.grant,
      packet.bindings, authorityFromAdmission,
      packet.persist, packet.transport, undefined, parseOpaqueChat(packet.initial.chat));
    replica.mesh = packet.mesh ? parseAutomationMeshConnection(packet.mesh) : undefined;
    replica.workspaceCheckpoint = retained?.prior.workspaceCheckpoint;
    if (replica.workspaceCheckpoint && packet.blind) replica.workspaceCheckpoint = bindMirror(replica.workspaceCheckpoint, packet.blind);
    replica.retainedStorage = retained?.storage === true;
    if (isStandingGrant(packet.grant)) await replica.confirmStorageAccess();
    if (packet.initial.scopeAuthoritySnapshot) replica.scopeAuthoritySnapshot = validateWorkerHistoryAuthority(packet.initial.scopeAuthoritySnapshot,
      packet.workspaceId, authorityFromAdmission.currentOwner);
    try {
      let baselines: Array<{ signed: string; document: string; objects: Record<string, string> }> = [];
      if (packet.initial.history) {
        if (!replica.scopeAuthoritySnapshot) throw new Error("Worker history requires an admitted signed scope authority");
        if ("basis" in packet.initial.history) throw new Error("Automation recovery requires original archive objects");
        const wire = parseOwnerHistorySnapshot(packet.initial.history);
        replica.history = { wire };
        baselines = [{ signed: wire.signedJson, document: wire.document,
          objects: Object.fromEntries(wire.proofs.map(proof => [proof.objectId, proof.bytes])) }];
      }
      replica.definition = packet.definition;
      if (retained) {
        replica.rawDocument = retained.prior.rawDocument;
        replica.authorizations = retained.prior.authorizations;
        replica.historyUsage = retained.prior.historyUsage ?? replica.historyUsage;
        if (!replica.workspaceCheckpoint) {
          replica.recoverWorkspace(decodeBlindBytes(replica.rawDocument), replica.authorizations);
        }
        const approvalProofs = WasmStateCore.authorizationRecordPages(packet.initial.authorization).flat() as WorkspaceChangeAuthorization[];
        replica.mergeWorkspaceApproval(sourceBytes, approvalProofs);
      } else {
        const proofs = WasmStateCore.authorizationRecordPages(packet.initial.authorization).flat() as WorkspaceChangeAuthorization[];
        replica.recoverWorkspace(sourceBytes, proofs, baselines);
      }
      replica.attachments = mergeAttachmentLocators(packet.initial.attachments);
      replica.tombstoned = replica.controlForRuntime().state === "deleted";
      if (!replica.mesh) await replica.syncWorkspaceMirror(false);
      else await replica.confirmAccess();
      if (expectedOrigin) replica.observationForRuntime(expectedOrigin, crypto.randomUUID());
      await replica.persistState();
      return replica;
    } catch (error) { throw error; }
  }

  static async renew(state: AuthenticatedReplicaState, packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin: string): Promise<AutomationReplica> {
    return AutomationReplica.renewExisting(authenticatedReplicaBytes(state), packet, profile, expectedOrigin, false);
  }

  /** Explicit owner adoption attaches a typed contract to the same durable legacy executor. */
  static async adoptLegacy(state: AuthenticatedReplicaState, packet: AutomationActivationPacket, profile: LocalProfile, expectedOrigin: string): Promise<AutomationReplica> {
    return AutomationReplica.renewExisting(authenticatedReplicaBytes(state), packet, profile, expectedOrigin, true);
  }

  private static async renewExisting(serialized: string, packet: ReplicaActivationPacket, profile: LocalProfile,
    expectedOrigin: string, adoptLegacy: boolean): Promise<AutomationReplica> {
    await initializeAutomerge();
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
    const prior = JSON.parse(serialized) as SerializedReplica;
    await validateSerialized(prior, profile, "renewal");
    return AutomationReplica.renewAdmitted(prior, packet, profile, expectedOrigin, adoptLegacy);
  }

  private static async renewAdmitted(prior: SerializedReplica, packet: ReplicaActivationPacket, profile: LocalProfile,
    expectedOrigin: string, adoptLegacy: boolean): Promise<AutomationReplica> {
    const serviceUpgrade = !adoptLegacy && isStandingGrant(packet.grant) && !isStandingGrant(prior.grant);
    const meshUpgrade = isMembershipGrant(packet.grant);
    const history = packet.initial.history ?? (serviceUpgrade || meshUpgrade ? prior.history?.wire : undefined);
    if (canonicalizeJson(prior.history?.wire ?? null) !== canonicalizeJson(history ?? null)) {
      throw new Error("Synchronize the verified history basis before renewing automation approval");
    }
    if (adoptLegacy && (prior.definition || packet.version !== 2 || !packet.definition)) {
      throw new Error("Explicit adoption requires an untyped replica and a new signed definition");
    }
    if (prior.tombstoned || prior.workspaceId !== packet.workspaceId || prior.bindings.boardId !== packet.bindings.boardId ||
      !adoptLegacy && prior.definition?.payload.id !== packet.definition?.payload.id) throw new Error("Automation renewal must preserve its executor and workspace");
    if (serviceUpgrade) assertStandingUpgrade(prior, packet);
    const retainedStorage = Boolean(meshUpgrade && (history || prior.workspaceCheckpoint?.configuration) && !packet.blind && prior.blind);
    const blind = retainedStorage && prior.blind
      ? { ...prior.blind, readToken: "", writeToken: "" } : packet.blind;
    if (!meshUpgrade && prior.blind?.origin !== blind?.origin) throw new Error(`Automation renewal storage origin mismatch: expected ${prior.blind?.origin}, received ${blind?.origin}`);
    const rotatedStorage = prior.blind?.contentKey !== blind?.contentKey ||
      prior.blind?.scopeId !== blind?.scopeId || prior.blind?.keyEpoch !== blind?.keyEpoch;
    if (rotatedStorage && hasPendingMirrorWrites(prior.workspaceCheckpoint)) throw new Error("Drain the exact pending upload before renewing approval with different storage credentials");
    let publish = false;
    const replica = await AutomationReplica.activatePacket({ ...packet,
      ...(blind ? { blind } : {}), persist: async value => {
      if (publish) await packet.persist!(value);
    }, initial: { ...packet.initial, ...(history ? { history,
      scopeAuthoritySnapshot: prior.scopeAuthoritySnapshot ?? packet.initial.scopeAuthoritySnapshot } : {}),
      chat: mergeOpaqueChat(prior.chat, packet.initial.chat),
      attachments: mergeAttachmentLocators(prior.attachments, packet.initial.attachments),
    } }, profile, expectedOrigin, { prior, storage: retainedStorage });
    if (replica.controlForRuntime().state === "deleted") throw new Error("Deleted automation cannot be renewed");
    replica.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, prior.applied);
    publish = true;
    await replica.persistState();
    return replica;
  }

  static async restore(state: AuthenticatedReplicaState, profile: LocalProfile,
    persist?: (serialized: string) => Promise<void>, transport: ReplicaTransport = defaultTransport): Promise<AutomationReplica> {
    await initializeAutomerge();
    const serialized = authenticatedReplicaBytes(state);
    if (!persist) throw new Error("Automation restore requires durable replica persistence");
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
    const value = JSON.parse(serialized) as SerializedReplica;
    await validateSerialized(value, profile, "restore");
    const replica = new AutomationReplica(profile, value.workspaceId, value.blind, value.grant,
      value.bindings, value.authority,
      persist, transport, value);
    if (replica.mesh) replica.assertActive();
    else await replica.confirmStorageAccess();
    replica.assertCheckpointAdmitted();
    replica.controlForRuntime();
    return replica;
  }

  /** Historical contracts permit owner inspection only. Never expose an expired writer to callers. */
  static async inspectForManagement(state: AuthenticatedReplicaState, profile: LocalProfile,
    persist: (serialized: string) => Promise<void>, transport: ReplicaTransport = defaultTransport): Promise<AutomationManagementInspector> {
    const value = await parseManagementReplica(authenticatedReplicaBytes(state), persist);
    await validateSerialized(value, profile, "management");
    return AutomationReplica.openManagedReplica(value, profile, persist, transport);
  }

  /** Rebuild only an unavailable local checkpoint, after a signed request by the current owner. */
  static async recoverAutomationAdmissionCheckpoint(state: AuthenticatedReplicaState, profile: LocalProfile,
    persist: (serialized: string) => Promise<void>, guard: (inspector: AutomationManagementInspector) => Promise<void>,
    requester: { workspaceId: string; personId: string }, transport: ReplicaTransport = defaultTransport): Promise<string> {
    const value = await parseManagementReplica(authenticatedReplicaBytes(state), persist);
    if (value.workspaceId !== requester.workspaceId || value.authority?.currentOwner?.personId !== requester.personId) {
      throw new Error("Only the current workspace owner can recover automation admission");
    }
    const replica = new AutomationReplica(profile, value.workspaceId, value.blind, value.grant,
      value.bindings, value.authority, persist, transport, value);
    validateSerializedShape(value, profile, "management");
    if (!replica.workspaceCheckpoint) {
      const wire = value.history?.wire;
      if (wire && "basis" in wire) throw new Error("Automation recovery requires original archive objects");
      const baselines = wire ? [{ signed: wire.signedJson, document: wire.document,
        objects: Object.fromEntries(wire.proofs.map(proof => [proof.objectId, proof.bytes])) }] : [];
      replica.recoverWorkspace(decodeBlindBytes(value.rawDocument), value.authorizations, baselines);
    } else await validateRestoredCheckpoint(value, profile);
    const epoch = value.grant.payload.accessEpoch;
    if (typeof epoch !== "number") throw new Error("Serialized automation grant epoch is missing");
    await validateSerializedGrant(value, profile, "management", epoch);
    await guard(replica.managementInspector());
    await replica.persistState();
    return replica.serialize();
  }

  private static openManagedReplica(value: SerializedReplica, profile: LocalProfile, persist: (value: string) => Promise<void>,
    transport: ReplicaTransport = defaultTransport): AutomationManagementInspector {
    return new AutomationReplica(profile, value.workspaceId, value.blind, value.grant,
      value.bindings, value.authority, persist, transport, value).managementInspector();
  }

  /** Restrict an already admitted instance to guarded management, sharing its durable progress and admission. */
  managementInspector(): AutomationManagementInspector {
    const replica = this;
    return Object.freeze({
      pull: (guard: () => Promise<void>) => replica.enqueue(async () => {
        if (replica.mesh) { await guard(); await replica.syncMesh(false); await guard(); return; }
        await replica.syncWorkspaceMirror(false, guard);
      }),
      renew: (packet: ReplicaActivationPacket, origin: string, adoptLegacy: boolean) => replica.enqueue(() =>
        AutomationReplica.renewAdmitted(JSON.parse(replica.serialize()) as SerializedReplica, packet, replica.profile, origin, adoptLegacy)),
      drainPending: (guard: () => Promise<void>) => replica.enqueue(async () => {
        if (replica.mesh && !replica.storageConfig) { await guard(); await replica.syncMesh(true); await guard(); return; }
        await replica.syncWorkspaceMirror(true, guard, true);
      }),
      prepareHistory: (authority: unknown, guard: () => Promise<void>) => replica.enqueue(() => replica.prepareHistory(authority, guard)),
      activateHistory: (baselineId: string, sourceHeads: string[], guard: () => Promise<void>) =>
        replica.enqueue(() => replica.activateHistory(baselineId, sourceHeads, guard)),
      rotateStorageCredentials: (nextBlind: BlindReplicaConfig, persist: (serialized: string) => Promise<void>,
        guard: () => void | Promise<void>) => AutomationReplica.rotateStorageCredentials(
        replica.serialize(), replica.profile, nextBlind, persist, guard, replica.transport),
      historyBaselineId: () => replica.history ? historyBaselineId(replica.history.wire) : undefined,
      assertOwner: (identity: WorkspaceWriteAuthorityEvidence["currentOwner"], deviceId: string) =>
        replica.assertOwnerDeviceForRuntime(identity, deviceId),
      describe: (origin: string, workspaceId: string, definitionId: string) =>
        replica.managementDescription(origin, workspaceId, definitionId),
      serialize: () => replica.serialize(),
    });
  }

  /** Apply a separately authorized Rusty policy revision without renewing the automation grant or running replication. */
  static async refreshStoragePolicy(state: AuthenticatedReplicaState, profile: LocalProfile, policyRevision: number,
    persist: (serialized: string) => Promise<void>, ensureCurrent: () => void | Promise<void>): Promise<AutomationManagementInspector> {
    const serialized = authenticatedReplicaBytes(state);
    const profileSnapshot = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    const checkCurrent = ensureCurrent;
    await checkCurrent();
    const prior = await parseManagementReplica(serialized, persist);
    await validateSerialized(prior, profileSnapshot, "management");
    await checkCurrent();
    if (!prior.blind) throw new Error("This participant has no encrypted storage connection");
    if (!Number.isSafeInteger(policyRevision) || policyRevision < 1 || policyRevision < prior.blind.policyRevision) {
      throw new Error("Rusty storage policy revision is stale or invalid");
    }

    if (prior.blind.policyRevision !== policyRevision) {
      prior.blind.policyRevision = policyRevision;
      prior.workspaceCheckpoint = bindMirror(prior.workspaceCheckpoint, prior.blind);
      await checkCurrent();
      await persist(JSON.stringify(prior));
      await checkCurrent();
    }
    return AutomationReplica.openManagedReplica(prior, profileSnapshot, persist);
  }

  /** Replace frozen Rusty storage credentials without changing grant, content, or executor provenance. */
  private static async rotateStorageCredentials(serialized: string, profile: LocalProfile, nextBlind: BlindReplicaConfig,
    persist: (serialized: string) => Promise<void>, ensureCurrent: () => void | Promise<void>,
    transport: ReplicaTransport = defaultTransport): Promise<AutomationManagementInspector> {
    const targetSnapshot = structuredClone(nextBlind);
    const profileSnapshot = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    const checkCurrent = ensureCurrent;
    await checkCurrent();
    const prior = await parseManagementReplica(serialized, persist);
    await validateSerialized(prior, profileSnapshot, "management");
    await checkCurrent();
    if (!prior.blind) throw new Error("This participant has no encrypted storage connection");
    const target = parseReplicaConfig(JSON.stringify(targetSnapshot));
    if (target.origin !== prior.blind.origin || target.scopeId !== prior.blind.scopeId ||
      target.workspaceId !== prior.workspaceId || target.servicePublicKey !== prior.blind.servicePublicKey ||
      target.removalPending) {
      throw new Error("Rusty credential rotation must preserve the pinned Worker storage scope");
    }
    const credentials = (value: BlindReplicaConfig) => canonicalizeJson([value.origin, value.scopeId, value.workspaceId,
      value.servicePublicKey, value.policyRevision, value.keyEpoch, value.contentKey, value.historicalContentKeys ?? null, value.historicalContentKeyVariants ?? null,
      value.readToken, value.writeToken]);
    if (credentials(prior.blind) === credentials(target)) {
      return AutomationReplica.openManagedReplica(prior, profileSnapshot, persist, transport);
    }
    if (!Number.isSafeInteger(prior.blind.policyRevision) || prior.blind.policyRevision < 1 ||
      !Number.isSafeInteger(target.policyRevision) || target.policyRevision <= prior.blind.policyRevision ||
      prior.blind.keyEpoch >= Number.MAX_SAFE_INTEGER || target.keyEpoch <= prior.blind.keyEpoch ||
      target.readToken === prior.blind.readToken || target.writeToken === prior.blind.writeToken) {
      throw new Error("Rusty credential rotation must advance policy and the content-key epoch while retaining every old key");
    }
    assertRetainsReplicaContentKeys(prior.blind, target);
    if (hasPendingMirrorWrites(prior.workspaceCheckpoint)) throw new Error("Drain the exact pending Worker upload before rotating storage credentials");

    const { purpose: _purpose, preferenceRevision: _preferenceRevision, ...targetCredentials } = target;
    prior.blind = { ...targetCredentials, cursor: prior.blind.cursor, lastUploaded: "" };
    validateStorageConfig(prior.blind, prior.workspaceId);
    await validateSerializedGrant(prior, profileSnapshot, "management", prior.grant.payload.accessEpoch!);
    prior.workspaceCheckpoint = bindMirror(prior.workspaceCheckpoint, prior.blind);
    await checkCurrent();
    await persist(JSON.stringify(prior));
    await checkCurrent();
    return AutomationReplica.openManagedReplica(prior, profileSnapshot, persist, transport);
  }

  private managementDescription(origin: string, workspaceId: string, definitionId: string) {
    if (workspaceId !== this.workspaceId || this.definition && this.definition.payload.id !== definitionId) {
      throw new Error("Automation definition does not match this existing workspace instance");
    }
    this.assertCheckpointAdmitted();
    let state: AutomationDesiredState = this.tombstoned ? "deleted" : "active";
    if (this.definition) {
      const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(this.rawDocument));
      try {
        const entity = document.entities[automationEntityId(definitionId)];
        if (!hasEntityKind(entity, "automation") || entity.executor.personId !== this.profile.identity.personId ||
          entity.executor.origin !== origin || entity.placement.parentId !== this.bindings.boardId ||
          parseAutomationDefinition(JSON.parse(entity.definition)).id !== definitionId) {
          throw new Error("Automation definition does not match its admitted executor and board");
        }
        state = this.tombstoned ? "deleted" : automationLifecycle(entity).state;
      } finally { Automerge.free(document); }
    }
    return { workspaceId: this.workspaceId, boardId: this.bindings.boardId,
      definitionId: this.definition?.payload.id ?? null, executorPersonId: this.profile.identity.personId,
      grantId: this.grant.payload.grantId, expiresAt: automationGrantExpiry(this.grant), serviceAccessVersion: 1 as const,
      state, adoptionRequired: !this.definition,
      historyUsage: { ...this.historyUsage, archiveRequired: historyBudgetExceeded(this.historyUsage) },
      ...(this.storageConfig ? { storage: { origin: this.blind.origin, scopeId: this.blind.scopeId, keyEpoch: this.blind.keyEpoch,
        servicePublicKey: this.blind.servicePublicKey, policyRevision: this.blind.policyRevision } } : {}) };
  }

  sync(): Promise<void> {
    return this.enqueue(async () => {
      await withAutomationSpan(automationTelemetry(), "automation.replication.sync", {
        "workspace.id": this.workspaceId,
        "board.id": this.bindings.boardId,
        "operation.scope": "local-admission,serialization,transport,decrypt-merge,confirmation",
      }, async span => {
        if (this.mesh && await this.tryMesh(true)) return;
        if (isStandingGrant(this.grant)) await this.confirmStorageAccess();
        await this.syncWorkspaceMirror(true);
        if (!this.tombstoned && this.controlForRuntime().state === "deleted") {
          this.tombstoned = true;
          await this.persistState();
        }
        span?.setAttribute("replication.phase", "confirm-public-delivery");
        await this.deliverPublicChanges(automationDiagnosticContext(span));
      });
    });
  }

  private async prepareWrite() {
    await this.confirmAccess();
    this.assertPersistence();
    this.assertCheckpointAdmitted();
    this.assertExecuting();
  }

  private jobBindings(): JobBindings {
    if (!isJobIntake(this.bindings)) throw new Error("Operation outside private task scope");
    return this.bindings;
  }

  createLead(eventId: string, normalized: NormalizedLead, decision: unknown, requestedColumn?: string): Promise<{ cardId: string; duplicate: boolean }> {
    normalized = structuredClone(normalized);
    decision = structuredClone(decision);
    return this.enqueue(async () => {
      const { columns, fieldIds } = this.jobBindings();
      await this.prepareWrite();
      const columnId = requestedColumn === undefined ? columns.lead : requestedColumn;
      if (columnId !== columns.lead && columnId !== columns.applied) throw new Error("Initial application column is not approved");
      const cardId = await deterministicCardId(eventId);
      const previous = Object.hasOwn(this.applied, eventId) ? this.applied[eventId] : undefined;
      if (previous) {
        if (previous.kind !== "lead") throw new Error("Automation event was already applied differently");
        return { cardId: previous.cardId, duplicate: true };
      }
      const posting = vacancyUrl(normalized.jobUrl);
      const existing = posting && this.candidates(true).find(candidate =>
        vacancyUrl(candidate.jobUrl) === posting || candidate.sources?.some(source => vacancyUrl(source.observation.jobUrl) === posting));
      if (existing) {
        const previousApplied = this.applied;
        this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
        this.applied[eventId] = { kind: "lead", cardId: existing.cardId, existing: true };
        try { await this.persistState(); }
        catch (error) { this.applied = previousApplied; throw error; }
        return { cardId: existing.cardId, duplicate: true };
      }
      const document = this.admittedDocument();
      try {
        if (isItem(document.entities[cardId])) {
          const previousApplied = this.applied;
          this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
          this.applied[eventId] = { kind: "lead", cardId, existing: true, ...(normalized.messageIds ? { messageIds: [...normalized.messageIds] } : {}) };
          try { await this.persistState(); }
          catch (error) { this.applied = previousApplied; delete this.applied[eventId]; throw error; }
          return { cardId, duplicate: true };
        }
        const values = this.leadValues(normalized, fieldIds);
        const card = { id: cardId,
          parentId: columnId, title: `${requiredText(normalized.company, "company")} — ${requiredText(normalized.role, "role")}`,
          body: normalized.message?.slice(0, 8_000) ?? "", values };
        if (this.grant.payload.automation!.version === 2 && !normalized.source) throw new Error("Source capture context is required for intake v2");
        const command = this.grant.payload.automation!.version === 2
          ? { ...card, kind: "createItemWithApplicationSource" as const, data: await captureApplicationSource(this.workspaceId,
            cardId, eventId, normalized.source!.origin, normalized.source!.page, normalized.jobUrl,
            { messageIds: normalized.messageIds }) }
          : { ...card, kind: "createItem" as const };
        return await this.commitCreation(document, command, eventId, { kind: "lead", cardId,
          ...(normalized.messageIds ? { messageIds: [...normalized.messageIds] } : {}) });
      } finally { Automerge.free(document); }
    });
  }

  createPrivateTask(input: { eventId: string; ownerPersonId: string; workspaceId: string; columnId: string; title: string; body: string }) {
    const { eventId, ownerPersonId, workspaceId, columnId, title, body } = input;
    return this.enqueue(async () => {
      if (!/^factory-[1-9][0-9]{0,18}$/.test(eventId) || workspaceId !== this.workspaceId ||
          isJobIntake(this.bindings) || columnId !== this.bindings.columns.inbox) throw new Error("Task scope mismatch");
      await this.prepareWrite();
      if (ownerPersonId !== this.authority.currentOwner.personId) throw new Error("Task scope mismatch");
      const document = this.admittedDocument();
      try {
        const cardId = await deterministicCardId(eventId);
        const command = { kind: "createItem" as const, id: cardId, parentId: columnId,
          title: requiredText(title, "title"), body: requiredText(body, "body"), values: {} };
        const digest = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(command)));
        const prior = this.appliedForRuntime(eventId);
        if (prior?.kind === "task" && prior.digest === digest) return { cardId, duplicate: true };
        if (prior || Object.hasOwn(document.entities, cardId)) throw new Error("Task event conflict");
        return await this.commitCreation(document, command, eventId, { kind: "task", cardId, digest });
      } finally { Automerge.free(document); }
    });
  }

  private async commitCreation(document: Automerge.Doc<WorkspaceDocumentV2>, command: Parameters<typeof executeOwnedCommand>[1],
    eventId: string, event: Extract<AppliedEvent, { kind: "lead" | "task" }>) {
    const result = await executeOwnedCommand(document, command, this.profile, actorIdForProfile(this.profile), await this.grantHash(),
      (purpose, binding) => this.executionSigningContext(purpose, binding));
    if (!result.ok) throw new Error(`Card creation rejected: ${result.error.message}`);
    const previousRaw = this.rawDocument;
    const previousAuthorizations = this.authorizations;
    const previousApplied = this.applied;
    const previousHistoryUsage = this.historyUsage;
    const previousRevision = this.contentRevision;
    const previousCheckpoint = this.workspaceCheckpoint;
    await this.commitAuthoredChange(Automerge.getChanges(document, result.value.newDoc), result.value.receipt.changeHash);
    this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
    this.applied[eventId] = { ...event, changeHash: result.value.receipt.changeHash };
    try { await this.persistState(); }
    catch (error) {
      this.rawDocument = previousRaw;
      this.authorizations = previousAuthorizations;
      this.applied = previousApplied;
      this.historyUsage = previousHistoryUsage;
      this.contentRevision = previousRevision;
      this.workspaceCheckpoint = previousCheckpoint;
      throw error;
    }
    return { cardId: event.cardId, duplicate: false };
  }

  moveCard(eventId: string, cardId: string, columnId: string, expectedWorkflow: ExpectedWorkflow): Promise<{ cardId: string; duplicate: boolean }> {
    return this.enqueue(async () => {
      const { columns } = this.jobBindings();
      await this.prepareWrite();
      if (columnId !== columns.applied && columnId !== columns.interview && columnId !== columns.rejected) {
        throw new Error("Automation may move cards only to approved application columns");
      }
      const previous = Object.hasOwn(this.applied, eventId) ? this.applied[eventId] : undefined;
      if (previous) {
        if (previous.kind !== "move" || previous.cardId !== cardId || previous.columnId !== columnId) {
          throw new Error("Automation event was already applied differently");
        }
        return { cardId, duplicate: true };
      }
      const document = this.admittedDocument();
      try {
        const item = document.entities[cardId];
        if (!isItem(item) || item.archivedAt) throw new Error("Application card is unavailable or archived");
        const currentWorkflow = itemWorkflow(item);
        if (workflowColumnId(document.entities, cardId) !== expectedWorkflow.columnId ||
          !currentWorkflow || !expectedWorkflow.changedAt || currentWorkflow.changedAt !== expectedWorkflow.changedAt ||
          currentWorkflow.columnId !== expectedWorkflow.columnId) {
          throw new Error("Application workflow changed; event requires review");
        }
        const result = await executeOwnedCommand(document, { kind: "moveEntity", entityId: cardId, parentId: columnId },
          this.profile, actorIdForProfile(this.profile), await this.grantHash(), (purpose, binding) => this.executionSigningContext(purpose, binding));
        if (!result.ok) throw new Error(`Application move rejected: ${result.error.message}`);
        const previousRaw = this.rawDocument;
        const previousAuthorizations = this.authorizations;
        const previousApplied = this.applied;
        const previousHistoryUsage = this.historyUsage;
        const previousRevision = this.contentRevision;
        const previousCheckpoint = this.workspaceCheckpoint;
        await this.commitAuthoredChange(Automerge.getChanges(document, result.value.newDoc), result.value.receipt.changeHash);
        this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
        this.applied[eventId] = { kind: "move", cardId, columnId, changeHash: result.value.receipt.changeHash };
        try { await this.persistState(); }
        catch (error) {
          this.rawDocument = previousRaw;
          this.authorizations = previousAuthorizations;
          this.applied = previousApplied;
          this.historyUsage = previousHistoryUsage;
          this.contentRevision = previousRevision;
          this.workspaceCheckpoint = previousCheckpoint;
          throw error;
        }
        return { cardId, duplicate: false };
      } finally { Automerge.free(document); }
    });
  }

  appendEmailNote(eventId: string, cardId: string, mail: ForwardedMail): Promise<{ cardId: string; duplicate: boolean } | { review: string }> {
    mail = structuredClone(mail);
    return this.enqueue(async () => {
      const fieldId = this.jobBindings().fieldIds.notes;
      await this.prepareWrite();
      if (!fieldId || !this.grant.payload.automation!.fieldIds.some(id => id === fieldId)) {
        return { review: "Email notes require an approved Notes field" };
      }
      const previous = Object.hasOwn(this.applied, eventId) ? this.applied[eventId] : undefined;
      if (previous) {
        if (previous.kind !== "note" || previous.cardId !== cardId) throw new Error("Automation event was already applied differently");
        return { cardId, duplicate: true };
      }
      const document = this.admittedDocument();
      try {
        const item = document.entities[cardId];
        if (!isItem(item) || item.archivedAt || !belongsToBoard(document, cardId, this.bindings.boardId)) {
          return { review: "Email note card is unavailable on the approved board" };
        }
        const existing = item.values[fieldId];
        if (existing !== undefined && existing !== null && typeof existing !== "string") {
          return { review: "Email notes require a text Notes field" };
        }
        const notes = typeof existing === "string" ? existing : "";
        const subject = mail.subject.replace(/^(?:(?:fwd?|wg):\s*)+/i, "").trim();
        const digest = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson({
          from: mail.from, date: mail.date, subject, text: mail.text.trim(),
        })));
        const marker = `[reflux-email:${digest}]: #`;
        const duplicate = notes.includes(marker) || Boolean(mail.text.trim() && notes.includes(mail.text.trim()));
        // Every newly accepted delivery gets a signed receipt, while its visible message appears once.
        const entry = duplicate ? "" : `${emailNoteText(mail)}\n\n${marker}\n`;
        const next = `${notes}${notes ? "\n\n" : ""}${entry}[reflux-delivery:${eventId}]: #`;
        const result = await executeOwnedCommand(document, { kind: "patchItem", entityId: cardId, values: { [fieldId]: next } },
          this.profile, actorIdForProfile(this.profile), await this.grantHash(),
          (purpose, binding) => this.executionSigningContext(purpose, binding));
        if (!result.ok) return { review: `Email note rejected: ${result.error.message}` };
        const previousRaw = this.rawDocument;
        const previousAuthorizations = this.authorizations;
        const previousApplied = this.applied;
        const previousHistoryUsage = this.historyUsage;
        const previousRevision = this.contentRevision;
        const previousCheckpoint = this.workspaceCheckpoint;
        await this.commitAuthoredChange(Automerge.getChanges(document, result.value.newDoc), result.value.receipt.changeHash);
        this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
        this.applied[eventId] = { kind: "note", cardId, changeHash: result.value.receipt.changeHash,
          messageIds: [mail.messageId, ...mail.references].filter((id): id is string => !!id) };
        try { await this.persistState(); }
        catch (error) {
          this.rawDocument = previousRaw;
          this.authorizations = previousAuthorizations;
          this.applied = previousApplied;
          this.historyUsage = previousHistoryUsage;
          this.contentRevision = previousRevision;
          this.workspaceCheckpoint = previousCheckpoint;
          throw error;
        }
        return { cardId, duplicate };
      } finally { Automerge.free(document); }
    });
  }

  candidates(includeArchived = false): AutomationCandidate[] {
    this.assertActive();
    const { fieldIds } = this.jobBindings();
    const document = this.admittedDocument();
    try {
      const messageIds = new Map<string, string[]>();
      for (const event of Object.values(this.applied)) {
        if (event.messageIds?.length) messageIds.set(event.cardId, [...new Set([...(messageIds.get(event.cardId) ?? []), ...event.messageIds])]);
      }
      const sources = new Map<string, ApplicationSourceData[]>();
      for (const entity of Object.values(document.entities)) {
        if (entity.kind !== "application_source") continue;
        const data = readApplicationSourceData(entity.data);
        sources.set(data.cardId, [...(sources.get(data.cardId) ?? []), data]);
      }
      return Object.values(document.entities).filter((entity): entity is Extract<WorkspaceDocumentV2["entities"][string], { body: string }> =>
        isItem(entity) && (includeArchived || !entity.archivedAt) && belongsToBoard(document, entity.id, this.bindings.boardId))
        .map(item => ({ cardId: item.id, title: item.title, company: stringValue(item.values[fieldIds.company]),
          role: stringValue(item.values[fieldIds.role]),
          ...(fieldIds.jobUrl && stringValue(item.values[fieldIds.jobUrl])
            ? { jobUrl: stringValue(item.values[fieldIds.jobUrl]) } : {}),
          ...(messageIds.has(item.id) ? { messageIds: [...messageIds.get(item.id)!] } : {}),
          columnId: workflowColumnId(document.entities, item.id) ?? item.placement.parentId ?? "",
          ...(includeArchived ? { archived: Boolean(item.archivedAt) } : {}),
          ...(itemWorkflow(item) ? { workflow: itemWorkflow(item) } : {}),
          ...(this.grant.payload.automation!.version === 2 || sources.has(item.id) ? { sources: sources.get(item.id) ?? [] } : {}),
        }));
    } finally { Automerge.free(document); }
  }

  accessObservationForRuntime() {
    this.assertActive();
    if (isMembershipGrant(this.grant)) return { state: "ready" as const, mode: "mesh" as const };
    return { state: "ready" as const, mode: isStandingGrant(this.grant) ? "service" as const : "legacy" as const,
      credentialExpiresAt: this.executionExpiry()! };
  }

  discoveryContext() {
    this.assertActive();
    return { version: 1, workspaceId: this.workspaceId, boardId: this.bindings.boardId,
      ownerPersonId: this.authority.currentOwner.personId, profile: this.employeeProfileForRuntime(),
      applications: this.candidates(true).map(({ sources, ...candidate }) => ({ ...candidate,
        sources: sources?.map(source => ({ recordId: source.recordId, atsId: source.atsId,
          jobUrl: source.observation.jobUrl,
          ...(source.observation.status === "available" ? { company: source.observation.company, title: source.observation.title } : {}) })) })),
      columns: this.bindingsForRuntime() };
  }

  applicationCvTemplate(title: unknown) {
    this.jobBindings();
    this.assertActive();
    if (typeof title !== "string" || !title.trim() || title.length > 200) throw new Error("CV template unavailable");
    const document = this.admittedDocument();
    try {
      const matches = Object.values(document.entities)
        .filter(entity => (hasEntityKind(entity, "document_template") || hasEntityKind(entity, "template")) &&
          !entity.archivedAt && entity.title === title);
      const template = matches[0];
      if (matches.length !== 1 || !template || !("markdown" in template) || typeof template.markdown !== "string" || !template.markdown.trim() ||
          new TextEncoder().encode(template.markdown).length > 24_000) throw new Error("CV template unavailable");
      return { ownerPersonId: this.authority.currentOwner.personId, workspaceId: this.workspaceId,
        template: { id: template.id, title: template.title, markdown: template.markdown } };
    } finally { Automerge.free(document); }
  }

  async commentedLeads() {
    const owner = this.authority.currentOwner;
    const boardId = this.bindings.boardId;
    const { lead } = this.jobBindings().columns;
    const currentLeads = this.candidates().filter(card => card.columnId === lead);
    const document = this.admittedDocument();
    let room: string;
    try { room = workspaceChatRoomId(document); }
    finally { Automerge.free(document); }
    const comments = await ownerLeadComments(this.chat?.messages ?? [], room, boardId, owner,
      new Set(currentLeads.map(card => card.cardId)), record => this.assertOwnerDeviceForRuntime({
        personId: owner.personId, publicKey: owner.publicKey, certificates: record.certificates,
      }, record.signed.payload.deviceId));
    return { ownerPersonId: owner.personId, workspaceId: this.workspaceId,
      leads: currentLeads.flatMap(({ cardId, title, company, role, jobUrl }) => {
        const commentId = comments.get(cardId);
        return commentId ? [{ cardId, title, company, role, jobUrl, commentId }] : [];
      }) };
  }

  postSummary(key: string, text: string): Promise<{ messageId: string }> {
    return this.enqueue(async () => {
      this.jobBindings();
      await this.prepareWrite();
      const document = this.admittedDocument();
      let room: string;
      try { room = workspaceChatRoomId(document); }
      finally { Automerge.free(document); }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(key) || !text.trim() || [...text].length > 8_000) throw new Error("Invalid run summary");
      const messageId = `${this.profile.device.deviceId}:summary-${await sha256Base64Url(new TextEncoder().encode(key))}`;
      const previous = this.chat;
      const existing = previous?.messages.find(value => (value as { signed?: { payload?: { id?: string } } })?.signed?.payload?.id === messageId);
      if (existing) {
        if ((existing as { signed: { payload: { text: string } } }).signed.payload.text !== text) throw new Error("Summary identity already has different content");
        return { messageId };
      }
      if ((previous?.messages.length ?? 0) >= 2_000) throw new Error("Chat summary history has reached its message limit");
      const context = await this.executionSigningContext("chat-message", { workspaceId: room });
      const evidence = signingEvidence(context);
      const signed = await signWithContext(context, { kind: "chat-message" as const, version: 1 as const,
        workspaceId: room, personId: this.profile.identity.personId, deviceId: this.profile.device.deviceId,
        id: messageId, createdAt: new Date().toISOString(), text, revision: 0 });
      const automationOperation = isStandingGrant(this.grant)
        ? await (await this.credentials()).attest({ kind: "chat-message", signature: signed.signature }) : undefined;
      const record = { signed, ...(automationOperation ? { automationOperation } : {}), publicKey: evidence.identity.publicKey, certificates: evidence.certificates,
        authority: { publicKey: this.authority.currentOwner.publicKey, certificates: this.authority.currentOwner.certificates,
          grant: this.grant } };
      const chat = previous ?? { version: 1 as const, messages: [], profiles: [], typing: [] };
      this.replaceEvidence(this.rawDocument, this.authorizations, this.authority, { ...chat, messages: [...chat.messages, record] });
      try { await this.persistState(); }
      catch (error) { this.replaceEvidence(this.rawDocument, this.authorizations, this.authority, previous); throw error; }
      return { messageId };
    });
  }

  employeeProfileForRuntime(): EmployeeProfile {
    const document = this.admittedDocument();
    try {
      const board = document.entities[this.bindings.boardId];
      const profile = hasEntityKind(board, "board") ? board.settings?.employee_profile : undefined;
      return profile && typeof profile === "object" && "stack" in profile && "work_profile" in profile
        && typeof profile.stack === "string" && typeof profile.work_profile === "string"
        ? { stack: profile.stack, work_profile: profile.work_profile } : emptyEmployeeProfile();
    } finally { Automerge.free(document); }
  }

  priorityBandsForRuntime(): Array<{ optionId: string; minScore: number }> | undefined {
    const document = this.admittedDocument();
    try {
      const board = document.entities[this.bindings.boardId];
      return hasEntityKind(board, "board") && board.priorityPolicy?.bands?.length
        ? board.priorityPolicy.bands.map(band => ({ ...band })) : undefined;
    } finally { Automerge.free(document); }
  }

  appliedForRuntime(eventId: string): AppliedEvent | undefined {
    return Object.hasOwn(this.applied, eventId) ? { ...this.applied[eventId]! } : undefined;
  }

  bindingsForRuntime(): AutomationGrantScope["columns"] { return { ...this.jobBindings().columns }; }

  async bindingScopeForRuntime(origin: string, cardId: string, sourceRecordId: string):
    Promise<Omit<ApplicationBindingExpected, "integrationId" | "eventId" | "eventHash" | "decisionHash">> {
    this.assertActive();
    const definition = this.definitionForRuntime();
    if (!definition) throw new Error("Application binding requires a signed automation definition");
    this.observationForRuntime(origin, crypto.randomUUID());
    const candidate = this.candidates().find(value => value.cardId === cardId);
    const source = candidate?.sources?.find(value => value.recordId === sourceRecordId);
    if (!candidate?.workflow || candidate.workflow.columnId !== candidate.columnId || !source ||
      source.workspaceId !== this.workspaceId || source.cardId !== cardId || source.observation.phase === "refresh") {
      throw new Error("Application binding requires a current card workflow and original source record");
    }
    return { ownerPersonId: this.authority.currentOwner.personId, origin, definitionId: definition.id,
      workspaceId: this.workspaceId, cardId, grantId: this.grant.payload.grantId,
      sourceRecordId, sourceHash: await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(source))),
      accessEpoch: this.authority.currentEpoch, workflow: { ...candidate.workflow } };
  }

  /** Check historical signature against present admitted source, grant, workflow and owner-device authority. */
  async verifyApplicationBindingForRuntime(value: ApplicationBindingProof,
    event: Pick<ApplicationBindingExpected, "origin" | "integrationId" | "eventId" | "eventHash" | "decisionHash">): Promise<ApplicationBindingPayload> {
    const proof = parseApplicationBindingProof(value);
    const captured = { raw: this.rawDocument, authority: this.authority, grant: this.grant };
    const scope = await this.bindingScopeForRuntime(event.origin, proof.signed.payload.cardId, proof.signed.payload.sourceRecordId);
    const payload = await verifyApplicationBinding(proof, { ...scope, ...event });
    await this.verifyApplicationBindingOwnerForRuntime(proof);
    this.assertActive();
    if (captured.raw !== this.rawDocument || captured.authority !== this.authority || captured.grant !== this.grant) {
      throw new Error("Application binding authority changed during verification");
    }
    return payload;
  }

  /** Exact durable retries retain historical intent, but never bypass present owner-device revocation. */
  async verifyApplicationBindingOwnerForRuntime(value: ApplicationBindingProof): Promise<void> {
    const proof = parseApplicationBindingProof(value);
    const p = proof.signed.payload;
    const captured = { raw: this.rawDocument, authority: this.authority };
    await verifyApplicationBinding(proof, { ownerPersonId: captured.authority.currentOwner.personId,
      origin: p.origin, integrationId: p.integrationId, definitionId: p.definitionId, workspaceId: this.workspaceId,
      cardId: p.cardId, grantId: p.grantId, eventId: p.eventId, eventHash: p.eventHash, decisionHash: p.decisionHash,
      sourceRecordId: p.sourceRecordId, sourceHash: p.sourceHash, accessEpoch: p.accessEpoch, workflow: p.workflow });
    this.assertOwnerDeviceForRuntime({ personId: p.personId, publicKey: proof.publicKey, certificates: proof.certificates }, p.deviceId);
    if (captured.raw !== this.rawDocument || captured.authority !== this.authority) {
      throw new Error("Application binding authority changed during verification");
    }
  }

  /** Callers authenticate their signed request first; this evaluates present rights against the actual replica. */
  assertOwnerDeviceForRuntime(identity: WorkspaceWriteAuthorityEvidence["currentOwner"], deviceId: string): void {
    if (this.deviceRoleForRuntime(identity, deviceId) !== "owner") {
      throw new Error("This action requires a currently authorized owner device");
    }
  }

  private deviceRoleForRuntime(identity: WorkspaceWriteAuthorityEvidence["currentOwner"], deviceId: string, grant?: AutomationExecutionGrant) {
    const authority = this.authority, now = Date.now();
    const key = canonicalizeJson([identity.personId, identity.publicKey, deviceId,
      identity.certificates.map(value => canonicalizeJson(value)).sort()]);
    const cached = this.deviceAccessCache.get(key);
    const credential = grant && isStandingGrant(grant) ? this.serviceCredential : undefined;
    const expiresAt = credential?.expiresAt ?? (grant && automationGrantExpiry(grant)) ?? Infinity;
    if (cached && cached.raw === this.rawDocument && cached.authority === authority && cached.grant === grant && cached.credential === credential &&
      cached.checkedAt <= now && now < expiresAt) return cached.role;
    const role = WasmStateCore.decideWorkspaceAccess({ snapshot: { workspaceId: this.workspaceId,
      genesisOwner: authority.genesisOwner, genesisEpoch: authority.genesisEpoch, expectedCurrentOwner: authority.currentOwner,
      document: Array.from(decodeBlindBytes(this.rawDocument)), ownershipTransfers: authority.ownershipTransfers,
      successionClaims: authority.successionClaims, revocations: authority.revocations,
      deviceRevocations: authority.deviceRevocations, departures: authority.departures },
    identity, deviceId, grant, departures: authority.departures, legacyAuthorityEvidence: [] }, now,
      credential && { credential: credential.evidence, issuerPublicKey: this.blind.servicePublicKey, scopeId: this.blind.scopeId });
    this.deviceAccessCache.set(key, { raw: this.rawDocument, authority, grant, credential, checkedAt: now, role });
    if (this.deviceAccessCache.size > 16) this.deviceAccessCache.delete(this.deviceAccessCache.keys().next().value!);
    return role;
  }

  /** Observation signatures use complete certificate evidence and current admitted device authority. */
  async signObservationForRuntime(origin: string, nonce: string): Promise<AutomationObservationProof> {
    await this.confirmAccess();
    const captured = { raw: this.rawDocument, authority: this.authority, grant: this.grant };
    const payload = this.observationForRuntime(origin, nonce);
    const revision = canonicalizeJson([this.grant.signature, this.authority.currentEpoch, payload.state, payload.heads]);
    const context = await resolveSigningContext({ profile: this.profile, certificates: [this.profile.certificate],
      purpose: payload.kind, binding: { origin, nonce, workspaceId: this.workspaceId, integrationId: payload.integrationId,
        grantId: payload.grantId }, authorityRevision: revision, expiresAt: this.executionExpiry(),
      current: async () => {
        this.assertActive();
        if (captured.raw !== this.rawDocument || captured.authority !== this.authority || captured.grant !== this.grant) {
          throw new Error("Automation observation authority changed during signing");
        }
        const role = this.deviceRoleForRuntime({ personId: this.profile.identity.personId,
          publicKey: this.profile.identity.publicKey, certificates: [this.profile.certificate] }, this.profile.device.deviceId, this.grant);
        if (role !== "automation") throw new Error("Automation observation requires its currently authorized device");
        return { personId: this.profile.identity.personId, deviceId: this.profile.device.deviceId, authorityRevision: revision };
      } });
    const evidence = signingEvidence(context);
    return parseAutomationObservationProof({ publicKey: evidence.identity.publicKey, certificates: evidence.certificates,
      signed: await signWithContext(context, payload) });
  }

  reviewIdentityForRuntime(origin: string, workspaceId: string, definitionId: string) {
    if (workspaceId !== this.workspaceId || this.definitionForRuntime()?.id !== definitionId) return null;
    this.observationForRuntime(origin, crypto.randomUUID());
    return { personId: this.profile.identity.personId, definitionId };
  }

  async reviewPageForRuntime(offset: number) {
    const captured = this.rawDocument;
    const choices = this.candidates().sort((left, right) => left.cardId.localeCompare(right.cardId))
      .flatMap<{ candidate: AutomationCandidate; source: ApplicationSourceData | undefined }>(candidate => {
      const originals = candidate.sources?.filter(source => source.observation.phase !== "refresh")
        .sort((left, right) => left.recordId.localeCompare(right.recordId)) ?? [];
      return originals.length ? originals.map(source => ({ candidate, source })) : [{ candidate, source: undefined }];
    });
    if (offset > choices.length) throw new Error("Application list changed; restart review");
    const options: ApplicationReviewOption[] = await Promise.all(choices.slice(offset, offset + 20).map(async ({ candidate, source }) => {
      const observation = source?.observation;
      return { cardId: candidate.cardId, displayTitle: (candidate.title ?? `${candidate.company} — ${candidate.role}`).slice(0, 256),
        sourceRecordId: source?.recordId ?? null,
        sourceHash: source ? await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(source))) : null,
        sourceTitle: observation?.status === "available" ? observation.title.slice(0, 256) : null,
        sourceCompany: observation?.status === "available" ? observation.company.slice(0, 128) : null,
        sourceStatus: observation?.status ?? null, workflow: candidate.workflow ?? null };
    }));
    if (captured !== this.rawDocument) throw new Error("Application list changed during review");
    return { options, offset, total: choices.length, hasMore: offset + options.length < choices.length,
      grantId: this.grant.payload.grantId, accessEpoch: this.authority.currentEpoch,
      automationState: this.controlForRuntime().state };
  }

  definitionForRuntime(): AutomationDefinition | undefined {
    return this.definition ? parseAutomationDefinition(this.definition.payload) : undefined;
  }

  controlForRuntime(): { state: AutomationDesiredState; heads: string[] } {
    if (!this.definition) return { state: "active", heads: [] };
    this.assertActive();
    if (this.admittedControl?.raw !== this.rawDocument) {
      const definition = this.definitionForRuntime()!;
      const document = this.admittedDocument();
      try {
        const entity = document.entities[automationEntityId(definition.id)];
        if (!hasEntityKind(entity, "automation") || entity.executor.personId !== this.profile.identity.personId ||
          canonicalizeJson(parseAutomationDefinition(JSON.parse(entity.definition))) !== canonicalizeJson(definition) ||
          entity.placement.parentId !== this.bindings.boardId) throw new Error("Automation CRDT definition does not match its signed activation");
        const approval = parseAutomationApproval(entity.approval);
        if (canonicalizeJson(approval.definition) !== canonicalizeJson(this.definition) || canonicalizeJson(approval.grant) !== canonicalizeJson(this.grant)) {
          throw new Error("Automation CRDT approval differs from its activated grant");
        }
        const lifecycle = automationLifecycle(entity);
        if (!isJobIntake(this.bindings) && lifecycle.state === "active") {
          const board = document.entities[this.bindings.boardId];
          const { inbox } = this.bindings.columns;
          if (!hasEntityKind(board, "board") || !taskInboxes(document, board).some(column => column.id === inbox)) {
            throw new Error("Task scope requires an active inbox on a private board");
          }
        }
        this.admittedControl = { raw: this.rawDocument, origin: entity.executor.origin, ...lifecycle };
      } finally { Automerge.free(document); }
    }
    return { state: this.tombstoned ? "deleted" : this.admittedControl.state, heads: [...this.admittedControl.heads] };
  }

  observationForRuntime(origin: string, nonce: string) {
    const definition = this.definitionForRuntime();
    if (!definition) throw new Error("Legacy automation has no confirmed control contract");
    const control = this.controlForRuntime();
    if (this.admittedControl?.origin !== origin) throw new Error("Automation executor origin differs from this Worker");
    return { kind: "automation-observation" as const, version: 1 as const, origin, integrationId: definition.id,
      workspaceId: this.workspaceId, grantId: this.grant.payload.grantId, nonce, issuedAt: Date.now(), ...control };
  }

  allowsSource(source: "website" | "email"): boolean {
    const definition = this.definitionForRuntime();
    const sources = definition?.parameters.sources;
    return this.controlForRuntime().state === "active" && (!definition || Array.isArray(sources) && sources.includes(source));
  }

  serialize(): string {
    return JSON.stringify({ version: 6,
      workspaceId: this.workspaceId,
      ...(this.storageConfig ? { blind: this.storageConfig } : {}),
      ...(this.mesh ? { mesh: this.mesh } : {}),
      ...(this.workspaceCheckpoint ? { workspaceCheckpoint: this.workspaceCheckpoint } : {}),
      ...(this.retainedStorage ? { retainedStorage: true as const } : {}),
      ...(this.history ? { history: this.history } : {}), ...(this.scopeAuthoritySnapshot ? { scopeAuthoritySnapshot: this.scopeAuthoritySnapshot } : {}),
      historyUsage: this.historyUsage,
      grant: this.grant, ...(this.definition ? { definition: this.definition } : {}), bindings: this.bindings, authority: this.authority, rawDocument: this.rawDocument,
      authorizations: this.authorizations, chat: this.chat, ...(this.tombstoned ? { tombstoned: true as const } : {}),
      ...(this.attachments.length ? { attachments: this.attachments } : {}),
      ...(this.publicDelivery ? { publicDelivery: this.publicDelivery } : {}),
      contentRevision: this.contentRevision,
      ...(this.pendingDelivery.length ? { pendingDelivery: this.pendingDelivery } : {}),
      ...(this.pendingPeerDelivery.length ? { pendingPeerDelivery: this.pendingPeerDelivery } : {}),
      applied: this.applied } satisfies SerializedReplica);
  }

  private async prepareHistory(authority: unknown, guard: () => Promise<void>): Promise<string[]> {
    const accepted = validateWorkerHistoryAuthority(authority, this.workspaceId, this.authority.currentOwner);
    await guard();
    await this.syncWorkspaceMirror(true, guard);
    const saved = this.workspaceCheckpoint;
    if (!saved?.configuration) throw new AutomationAdmissionCheckpointUnavailable();
    const config = JSON.parse(saved.configuration) as { archiveAuthority?: unknown };
    if (config.archiveAuthority && canonicalizeJson(config.archiveAuthority) !== canonicalizeJson(accepted)) {
      throw new Error("History scope authority changed before preparation");
    }
    const document = this.admittedDocument();
    let heads: string[];
    try { heads = Automerge.getHeads(document).sort(); } finally { Automerge.free(document); }
    const previousAuthority = this.scopeAuthoritySnapshot;
    this.scopeAuthoritySnapshot = accepted;
    this.workspaceCheckpoint = { ...saved, revision: crypto.randomUUID(), configuration: JSON.stringify({ ...config, archiveAuthority: accepted }) };
    try { await guard(); await this.persistState(); }
    catch (error) { this.scopeAuthoritySnapshot = previousAuthority; this.workspaceCheckpoint = saved; throw error; }
    return heads;
  }

  private async activateHistory(baselineId: string, sourceHeads: string[], guard: () => Promise<void>): Promise<void> {
    const runtime = await this.syncWorkspaceMirror(false, guard);
    const active = await runtime.activeArchive();
    if (!active || active.route.baselineId !== baselineId || active.route.scopeId !== this.blind.scopeId) {
      throw new Error("Expected admitted workspace archive is unavailable");
    }
    await this.verifyArchivedFrontier(baselineId, sourceHeads, guard);
    const revision = this.workspaceCheckpoint?.revision;
    const ensureCurrent = async () => {
      await guard(); this.assertActive();
      if (!revision || this.workspaceCheckpoint?.revision !== revision) throw new Error("Workspace archive authority changed during reading");
    };
    const keyset = parseReplicaContentKeys(this.blind);
    const epoch = String(active.route.keyEpoch);
    const keys = active.route.keyEpoch === keyset.keyEpoch ? [keyset.contentKey]
      : keyset.historicalContentKeyVariants?.[epoch] ?? (keyset.historicalContentKeys?.[epoch] ? [keyset.historicalContentKeys[epoch]!] : []);
    if (!keys.length) throw new Error("Workspace archive reading key is unavailable");
    const fetcher = this.transport.fetch ?? this.storageFetcher() ?? automationPublicDeliveryHttp.request;
    const remote = createArchiveRemote(this.blind, { fetch: fetcher, ensureCurrent });
    let evidence: Awaited<ReturnType<typeof fetchWorkspaceHistoryBaselineEvidence>> | undefined;
    let failure: unknown;
    for (const encoded of keys) {
      const key = decodeBlindBytes(encoded);
      try {
        const read = createLocatedWorkspaceArchiveReader({ baseline: active.baseline, locator: active.route.locator,
          scope: { scopeId: active.route.scopeId, keyEpoch: active.route.keyEpoch, key },
          download: (id, maximumBytes) => remote.download(id, maximumBytes), ensureCurrent });
        evidence = await fetchWorkspaceHistoryBaselineEvidence(active.baseline, read, ensureCurrent, maximumSnapshotBytes);
        await runtime.verifyHistoryLineage([evidence]);
        break;
      } catch (error) { await ensureCurrent(); failure = error; }
      finally { key.fill(0); }
    }
    if (!evidence) throw failure ?? new Error("Workspace archive originals are unavailable");
    await ensureCurrent();
    if (this.historyUsage.baselineId !== baselineId) throw new Error("Workspace history pressure differs from the active baseline");
    const previous = this.history;
    this.history = { wire: { signedJson: evidence.signed, document: evidence.document,
      proofs: Object.entries(evidence.objects).map(([objectId, bytes]) => ({ objectId, bytes })) } };
    try { await this.persistState(); } catch (error) { this.history = previous; throw error; }
  }

  private async verifyArchivedFrontier(baseline: string, heads: string[], guard: () => Promise<void>): Promise<void> {
    const checkpoint = this.workspaceCheckpoint;
    if (!checkpoint?.configuration) throw new Error("WorkspaceEngine archive checkpoint is unavailable");
    const { rejection } = JSON.parse(evaluateWorkspace(checkpoint.configuration, "null", checkpoint.bytes,
      JSON.stringify({ type: "verifyArchivedFrontier", baseline, heads }), Date.now())) as { rejection?: string | null };
    if (rejection) throw new Error(rejection);
    await guard();
  }

  private async deliverPublicChanges(diagnosticContext?: Context): Promise<void> {
    if (!this.transport.publicDelivery || isStandingGrant(this.grant) || isMembershipGrant(this.grant) ||
        this.tombstoned || this.controlForRuntime().state !== "active") return;
    const document = this.admittedDocument();
    const board = document.entities[this.bindings.boardId];
    if (!hasEntityKind(board, "board")) return;
    const origin = board.publicationOrigin ?? this.blind.origin;
    const sourceHeads = Automerge.getHeads(document).sort();
    const captured = { raw: this.rawDocument, authority: this.authority, grant: this.grant };
    const ensureCurrent = async () => {
      this.assertActive(); this.assertExecuting();
      if (captured.raw !== this.rawDocument || captured.authority !== this.authority || captured.grant !== this.grant ||
        this.deviceRoleForRuntime({ personId: this.profile.identity.personId, publicKey: this.profile.identity.publicKey,
          certificates: [this.profile.certificate] }, this.profile.device.deviceId, this.grant) !== "automation") {
        throw new Error("Public delivery authority changed");
      }
    };
    try {
      // The admitted document itself is durable; this marker records an unconfirmed delivery across restarts.
      this.publicDelivery = { pending: true, sourceHeads };
      await this.persistState();
      await this.transport.publicDelivery({ origin, workspaceId: this.workspaceId, boardId: this.bindings.boardId,
        identity: this.profile.identity, deviceId: this.profile.device.deviceId, certificates: [this.profile.certificate],
        grant: this.grant, sourceHeads, ensureCurrent, diagnosticContext,
        ensureSourceCovers: async heads => {
          const missing = heads.filter(head => !Automerge.hasHeads(document, [head]));
          if (!missing.length) return;
          if (!this.history) throw new Error("Synchronize this board before public delivery");
          await this.verifyArchivedFrontier(historyBaselineId(this.history.wire), missing, ensureCurrent);
        },
        sign: async payload => {
          const context = await this.executionSigningContext("rusty-publication-command", {
            boardId: payload.boardId, challengeId: payload.challengeId, projectionHash: payload.projectionHash });
          return signWithContext(context, payload);
        },
        buildProjection: current => automationPublicProjection(document, this.workspaceId, this.bindings.boardId, current) });
      await ensureCurrent();
      this.publicDelivery = { pending: false, sourceHeads };
      await this.persistState();
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Public delivery unavailable";
      recordAutomationException(cause, { event: "automation.public_delivery.failed", operation: "public-board-delivery",
        "workspace.id": this.workspaceId, "board.id": this.bindings.boardId });
      this.publicDelivery = { pending: true, sourceHeads, error };
      await this.persistState();
      console.error(JSON.stringify({ event: "automation.public-delivery-failed", workspaceId: this.workspaceId, error: "delivery failed; inspect OpenTelemetry exception details" }));
    } finally { Automerge.free(document); }
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.running.then(action, action);
    this.running = next.then(() => undefined, () => undefined);
    return next;
  }

  private get blind(): BlindReplicaConfig {
    if (!this.storageConfig) throw new Error("This participant has no encrypted storage connection");
    return this.storageConfig;
  }

  private replaceEvidence(rawDocument: string, authorizations: WorkspaceChangeAuthorization[],
    authority: WorkspaceWriteAuthorityEvidence, chat: OpaqueChatBatch | null = this.chat): void {
    if (rawDocument === this.rawDocument && authorizations === this.authorizations && authority === this.authority && chat === this.chat) return;
    this.rawDocument = rawDocument;
    this.authorizations = authorizations;
    this.authority = authority;
    this.chat = chat;
    this.contentRevision = crypto.randomUUID();
  }

  private admittedDocument(): Automerge.Doc<WorkspaceDocumentV2> {
    this.assertActive();
    this.assertCheckpointAdmitted();
    return Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(this.rawDocument), { actor: actorIdForProfile(this.profile) });
  }

  private assertCheckpointAdmitted(): void {
    // All checkpoint entry points validate the projection before installing it.
    if (!this.workspaceCheckpoint?.configuration || !this.rawDocument) throw new AutomationAdmissionCheckpointUnavailable();
  }

  /** Worker signs under its own admitted Automation authority, without consulting any browser-local identity store. */
  private executionSigningContext(purpose: string, binding: Record<string, string | number>) {
    const captured = { raw: this.rawDocument, authority: this.authority, grant: this.grant, revision: this.contentRevision,
      key: this.profile.privateKeys.devicePrivateKey, certificate: canonicalizeJson(this.profile.certificate) };
    return resolveSigningContext({ profile: this.profile, certificates: [this.profile.certificate], purpose, binding,
      authorityRevision: captured.revision, expiresAt: this.executionExpiry(), current: async () => {
        this.assertActive(); this.assertExecuting();
        if (captured.raw !== this.rawDocument || captured.authority !== this.authority || captured.grant !== this.grant ||
          captured.revision !== this.contentRevision || captured.key !== this.profile.privateKeys.devicePrivateKey ||
          captured.certificate !== canonicalizeJson(this.profile.certificate) ||
          this.deviceRoleForRuntime({ personId: this.profile.identity.personId, publicKey: this.profile.identity.publicKey,
            certificates: [this.profile.certificate] }, this.profile.device.deviceId, this.grant) !== "automation") {
          throw new Error("Automation signing authority changed during authoring");
        }
        return { personId: this.profile.identity.personId, deviceId: this.profile.device.deviceId, authorityRevision: captured.revision };
      } });
  }
  private leadValues(normalized: NormalizedLead, fieldIds: AutomationFieldBindings): Record<string, string> {
    const scope = this.grant.payload.automation!;
    const values: Record<string, string> = {
      [fieldIds.company]: requiredText(normalized.company, "company"),
      [fieldIds.role]: requiredText(normalized.role, "role"),
    };
    if (normalized.jobUrl) values[fieldIds.jobUrl] = normalized.jobUrl.slice(0, 2048);
    if (fieldIds.roleType && normalized.roleType) values[fieldIds.roleType] = normalized.roleType.slice(0, 256);
    if (fieldIds.seniority && normalized.seniority) values[fieldIds.seniority] = normalized.seniority.slice(0, 256);
    if (fieldIds.notes && normalized.message) values[fieldIds.notes] = normalized.source?.origin === "email"
      ? normalized.message : normalized.message.slice(0, 8_000);
    if (fieldIds.sourceText && normalized.sourceText !== undefined) values[fieldIds.sourceText] = normalized.sourceText;
    for (const fieldId of Object.keys(values)) {
      if (!scope.fieldIds.some(id => id === fieldId)) throw new Error("Automation field binding exceeds the signed grant scope");
    }
    return values;
  }

  private async grantHash(): Promise<string> {
    return sha256Base64Url(new TextEncoder().encode(canonicalizeJson(this.grant)));
  }

  private credentials() {
    this.serviceClient ??= this.connectCredentialIssuer().catch((error: unknown) => {
      this.serviceClient = undefined;
      throw new RustyAutomationAccessError("unavailable", error);
    });
    return this.serviceClient;
  }

  private async connectCredentialIssuer() {
    const { identity, device, certificate, privateKeys } = this.profile;
    const { origin, servicePublicKey, scopeId } = this.blind;
    const deviceRequest = { origin, servicePublicKey, identity, deviceId: device.deviceId, devicePublicKey: device.publicKey };
    const status = await readRustyIdentityAuthorityStatus(deviceRequest);
    let view = status.payload.view;
    if (!view) {
      view = await createLocalRootIdentityAuthorityView(this.profile, { certificates: [certificate], revocations: [] },
        emptyIdentityProfileState(identity.personId));
      await publishRustyIdentityAuthorityView({ ...deviceRequest, view,
        signAuthorization: payload => signEnvelope(privateKeys.devicePrivateKey, payload, device.deviceId) });
    }
    return createRustyAutomationCredentials({ ...deviceRequest, scopeId, view, workspaceId: this.workspaceId,
      grantId: this.grant.payload.grantId, approvalSignature: this.grant.signature, policyEpoch: this.grant.payload.accessEpoch!,
      signAuthorization: payload => signEnvelope(privateKeys.devicePrivateKey, payload, device.deviceId) });
  }

  private storageFetcher(): RustyFetch | undefined {
    if (isStandingGrant(this.grant) || isMembershipGrant(this.grant) && this.storageConfig) {
      return async (url, init) => (await this.credentials()).fetch(url, init);
    }
  }

  private async confirmAccess(): Promise<void> {
    if (this.mesh && await this.tryMesh(false)) return;
    if (isStandingGrant(this.grant)) await this.confirmStorageAccess();
    await this.syncWorkspaceMirror(false);
  }

  private async tryMesh(send: boolean): Promise<boolean> {
    if (!this.mesh) return false;
    try { await this.syncMesh(send); return true; }
    catch (error) {
      if (!isMeshNetworkFailure(error)) throw error;
      // Retained mirror keys preserve queued bytes, but grant no network access.
      if (this.storageConfig && !this.retainedStorage) return false;
      throw new MeshAutomationAccessError("unavailable", error);
    }
  }

  private async syncMesh(send: boolean): Promise<void> {
    const connection = this.mesh, mesh = this.transport.mesh;
    if (!connection || !mesh || !isMembershipGrant(this.grant)) throw new MeshAutomationAccessError("unavailable");
    const guard = async () => { this.assertActive(); this.assertCheckpointAdmitted(); };
    if (send) await this.flushPendingPeerDelivery(guard);
    const store: AutomationMeshStore = {
      checkpoint: this.workspaceCheckpointStore(guard),
      read: async () => { await guard(); return decodeBlindBytes(this.rawDocument); },
      baselineId: this.history ? historyBaselineId(this.history.wire) : undefined,
      ensureCurrent: () => { this.assertActive(); },
      applyProjection: async (document, proofs, authority, history) => {
        await guard();
        const checkpoint = this.workspaceCheckpoint;
        if (!checkpoint?.configuration || canonicalizeJson(authority) !== canonicalizeJson(this.authority)) throw new Error("Mesh workspace authority changed");
        if (encodeBlindBytes(document) !== this.rawDocument || canonicalizeJson(proofs) !== canonicalizeJson(this.authorizations) ||
          history && (!this.history || canonicalizeJson(history) !== canonicalizeJson(this.history.wire))) {
          throw new Error("Mesh projection differs from its admitted checkpoint");
        }
        await guard();
      },
      ...(this.transport.meshReceiptVerified ? { onPeerAck: () => this.flushPendingPeerDelivery(guard) } : {}),
    };
    if (isJobIntake(this.bindings)) {
      store.readChat = async () => { await guard(); return structuredClone(this.chat); };
      store.mergeChat = async chat => {
        await guard();
        const previous = this.chat;
        this.chat = mergeOpaqueChat(previous, chat);
        try { await this.persistState(); } catch (error) { this.chat = previous; throw error; }
      };
    }
    await mesh({ workspaceId: this.workspaceId, connection, authority: this.authority, profile: this.profile,
      grant: this.grant, archiveAuthority: this.scopeAuthoritySnapshot }, store, async peer => {
      await guard();
      if (canonicalizeJson(peer.authority) !== canonicalizeJson(this.authority)) throw new Error("Mesh workspace authority changed");
      if (send) await peer.publish();
      await guard();
    });
  }

  private async flushPendingPeerDelivery(guard: () => Promise<void>): Promise<void> {
    while (this.pendingPeerDelivery.length) {
      const current = this.pendingPeerDelivery[0]!;
      if (!this.transport.meshReceiptVerified) throw new Error("Verified peer delivery requires its durable observer");
      await guard();
      await this.transport.meshReceiptVerified(current.receipt, current.applied);
      await guard();
      const previous = this.pendingPeerDelivery;
      this.pendingPeerDelivery = previous.slice(1);
      try { await this.persistState(); } catch (error) { this.pendingPeerDelivery = previous; throw error; }
    }
  }

  private authorityMatchesSnapshot(authority: WorkspaceWriteAuthorityEvidence, raw: unknown): boolean {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const snapshot = raw as Record<string, unknown>;
    return snapshot.workspaceId === this.workspaceId && Array.isArray(snapshot.document) && snapshot.document.length === 0 &&
      canonicalizeJson(snapshot.genesisOwner) === canonicalizeJson(authority.genesisOwner) && snapshot.genesisEpoch === authority.genesisEpoch &&
      canonicalizeJson(snapshot.expectedCurrentOwner) === canonicalizeJson(authority.currentOwner) &&
      canonicalizeJson(snapshot.ownershipTransfers) === canonicalizeJson(authority.ownershipTransfers) &&
      canonicalizeJson(snapshot.successionClaims) === canonicalizeJson(authority.successionClaims) &&
      canonicalizeJson(snapshot.revocations) === canonicalizeJson(authority.revocations) &&
      canonicalizeJson(snapshot.deviceRevocations) === canonicalizeJson(authority.deviceRevocations) &&
      canonicalizeJson(snapshot.departures) === canonicalizeJson(authority.departures);
  }

  private workspaceCheckpointStore(guard: () => Promise<void>, mirror = false): WorkspaceCheckpointStore & { assertSettled(): void } {
    const config = this.workspaceCheckpoint?.configuration;
    if (!config) throw new AutomationAdmissionCheckpointUnavailable();
    let staged: { base: string; revision: string; bytes: string; configuration: string } | undefined;
    const current = () => {
      if (staged && staged.base !== this.workspaceCheckpoint?.revision) throw new Error("Automation checkpoint changed during mirror sync");
      return staged ?? this.workspaceCheckpoint;
    };
    return {
      supportsAuthorityCommit: true,
      assertSettled() { if (staged) throw new Error(pendingReviewMessage); },
      read: async () => { await guard(); return current(); },
      compareAndSet: async (revision, bytes, _projection, reviewPending, receipt, peerAck, authorityCommit) => {
        await guard();
        const previous = this.workspaceCheckpoint;
        if (!previous || current()?.revision !== revision || previous.configuration !== config) return false;
        // Rusty can deliver a child before its parent. Keep the engine's partial
        // checkpoint local to this pass until it admits the whole dependency chain.
        if (reviewPending) {
          if (!mirror || receipt || peerAck || authorityCommit) throw new Error(pendingReviewMessage);
          staged = { base: previous.revision, revision: crypto.randomUUID(), configuration: config, bytes };
          return true;
        }
        staged = undefined;
        if (previous.bytes === bytes && !receipt && !peerAck && !authorityCommit) return true;
        if (authorityCommit?.grantUpdate) throw new Error("Automation grant update requires explicit renewal");
        const projection = readWorkspaceProjection(config, bytes);
        const priorAuthority = this.authority;
        let nextAuthority = priorAuthority;
        if (authorityCommit) {
          if (!authorityCommit.before || !authorityCommit.after || !this.authorityMatchesSnapshot(priorAuthority, authorityCommit.before)) {
            throw new Error("Automation workspace authority changed before commit");
          }
          nextAuthority = projection.authority;
          if (!this.authorityMatchesSnapshot(nextAuthority, authorityCommit.after)) throw new Error("Automation authority differs from its checkpoint");
        }
        const raw = this.rawDocument, proofs = this.authorizations, pending = this.pendingDelivery, peerPending = this.pendingPeerDelivery,
          previousHistory = this.history, previousUsage = this.historyUsage, priorRevision = this.contentRevision;
        const usage = projection.usage;
        const currentBaseline = this.history ? historyBaselineId(this.history.wire) : null;
        if (usage.baselineId !== currentBaseline) {
          if (!usage.baselineId) throw new Error("Workspace archive lineage regressed");
          const history = readWorkspaceHistory(config, bytes);
          if (historyBaselineId(history) !== usage.baselineId) throw new Error("Workspace archive lineage changed during projection");
          this.history = { wire: history };
        }
        this.workspaceCheckpoint = { ...previous, revision: crypto.randomUUID(), bytes };
        this.authority = nextAuthority;
        if (nextAuthority !== priorAuthority) this.contentRevision = crypto.randomUUID();
        this.rawDocument = encodeBlindBytes(projection.document);
        this.authorizations = projection.proofs;
        this.historyUsage = usage;
        if (receipt && this.transport.receiptVerified) {
          const covered = new Set(receipt.coveredHashes);
          const applied = Object.fromEntries(Object.entries(this.applied).filter(([, event]) => event.changeHash && covered.has(event.changeHash)));
          if (Object.keys(applied).length) this.pendingDelivery = [...pending, { ...receipt, applied }];
        }
        if (peerAck && this.transport.meshReceiptVerified) {
          const covered = new Set(peerAck.coveredHashes);
          const applied = Object.fromEntries(Object.entries(this.applied).filter(([, event]) => event.changeHash && covered.has(event.changeHash)));
          if (Object.keys(applied).length) this.pendingPeerDelivery = [...peerPending, { receipt: {
            kind: "mesh-workspace-delivery", peerDeviceId: peerAck.device, frameId: peerAck.frameId }, applied }];
        }
        try { await this.persistState(); }
        catch (error) { this.workspaceCheckpoint = previous; this.rawDocument = raw; this.authorizations = proofs; this.pendingDelivery = pending;
          this.authority = priorAuthority; this.contentRevision = priorRevision;
          this.history = previousHistory; this.historyUsage = previousUsage; this.pendingPeerDelivery = peerPending; throw error; }
        return true;
      },
    };
  }

  private async syncWorkspaceMirror(send: boolean, guard: () => Promise<void> = async () => this.assertActive(), drain = false) {
    const config = this.workspaceCheckpoint?.configuration;
    if (!config || !this.storageConfig) throw new AutomationAdmissionCheckpointUnavailable();
    if (this.transport !== defaultTransport && !this.transport.fetch &&
      (this.transport.inventory !== defaultTransport.inventory || this.transport.upload !== defaultTransport.upload ||
       this.transport.download !== defaultTransport.download)) throw new Error("Custom Rusty transport requires a fetch adapter");
    const storage = this.workspaceCheckpointStore(guard, !drain);
    const runtime = new BrowserWorkspaceRuntime({ workspace: this.workspaceId, config: null, initialSnapshot: null,
      policy: { evaluateWorkspace }, storage, blobs: new MeshBlobStore(new MemoryMeshStore()),
      rusty: { access: { ...this.storageConfig, client: "automation", clientBuild: undefined },
        fetch: this.transport.fetch ?? this.storageFetcher() ?? automationPublicDeliveryHttp.request },
      ...(this.transport.receiptVerified ? { onMirrorReceipt: () => this.flushPendingDelivery(guard) } : {}),
      connect: async () => { throw new Error("Automation mirror does not open peer routes"); }, handshake: () => undefined });
    await guard();
    if (send) await this.flushPendingDelivery(guard);
    if (drain) {
      await runtime.drainMirrorUpload();
      await guard();
      return runtime;
    }
    const result = await runtime.syncMirror(send);
    await guard();
    storage.assertSettled();
    this.assertCheckpointAdmitted();
    if (!result.checked || send && !result.complete) throw new Error("Automation workspace mirror has not completed");
    return runtime;
  }

  private async flushPendingDelivery(guard: () => Promise<void>): Promise<void> {
    while (this.pendingDelivery.length) {
      const current = this.pendingDelivery[0]!;
      if (!this.transport.receiptVerified) throw new Error("Verified delivery evidence requires its durable observer");
      await guard();
      await this.transport.receiptVerified(current.receipt, current.object, current.requestId, current.applied);
      await guard();
      const previous = this.pendingDelivery;
      this.pendingDelivery = previous.slice(1);
      try { await this.persistState(); } catch (error) { this.pendingDelivery = previous; throw error; }
    }
  }

  private async confirmStorageAccess(): Promise<void> {
    if (isStandingGrant(this.grant) || isMembershipGrant(this.grant) && this.storageConfig) {
      try {
        const credentials = await this.credentials();
        this.serviceCredential = await credentials.confirm();
      }
      catch (error) {
        this.serviceCredential = undefined;
        this.serviceClient = undefined;
        throw error;
      }
    }
    this.assertActive();
  }

  private executionExpiry(): number | undefined {
    return isStandingGrant(this.grant) ? this.serviceCredential?.expiresAt ?? 0
      : automationGrantExpiry(this.grant) ?? undefined;
  }

  private assertActive(): void {
    assertLegacyGrantCurrent(this.grant);
    const { identity, device, certificate } = this.profile;
    if (this.rawDocument && this.deviceRoleForRuntime({ ...identity, certificates: [certificate] }, device.deviceId, this.grant) !== "automation") {
      throw isMembershipGrant(this.grant) ? new MeshAutomationAccessError("denied") : new RustyAutomationAccessError("denied");
    }
    if (!isStandingGrant(this.grant) && !isMembershipGrant(this.grant)) return;
    if ((this.executionExpiry() ?? Infinity) <= Date.now() || this.grant.payload.accessEpoch !== this.authority.currentEpoch) {
      throw isMembershipGrant(this.grant) ? new MeshAutomationAccessError("denied") : new RustyAutomationAccessError("denied");
    }
  }

  private assertExecuting(): void {
    const control = this.controlForRuntime();
    if (control.state !== "active") throw new AutomationControlError(control.state);
  }

  private assertPersistence(): void {
    if (!this.persistHook) throw new Error("Durable replica persistence is required before automation actions");
  }

  private async persistState(): Promise<void> {
    if (!this.persistHook) return;
    await this.persistHook(this.serialize());
  }

  private recoverWorkspace(document: Uint8Array, proofs: WorkspaceChangeAuthorization[],
    baselines: Array<{ signed: string; document: string; objects: Record<string, string> }> = []) {
    if (this.history && !baselines.length) throw new Error("Automation history recovery requires original archive baselines");
    const { currentOwner, currentEpoch, ...controls } = this.authority;
    const mirror = mirrorScope(this.storageConfig);
    const configuration = JSON.stringify({ localPerson: this.profile.identity.personId,
      localDevice: this.profile.device.deviceId, localAccessEpoch: this.grant.payload.accessEpoch ?? currentEpoch,
      archiveAuthority: this.scopeAuthoritySnapshot, mirror });
    const snapshot = { ...controls, workspaceId: this.workspaceId, expectedCurrentOwner: currentOwner,
      document: Array.from(document) };
    const result = JSON.parse(evaluateWorkspace(configuration, JSON.stringify({ snapshot, proofs, baselines }), undefined,
      JSON.stringify({ type: "recoverEditor" }), Date.now())) as {
        checkpoint: string; editorDocument?: number[]; recoveryDecisions?: Array<{ status: { type: string } }>;
        rejection?: string | null;
      };
    if (result.rejection) throw new Error(result.rejection);
    if (!result.editorDocument || !result.recoveryDecisions || result.recoveryDecisions.some(decision => decision.status.type !== "admitted")) {
      throw new Error("Automation activation requires fully admitted workspace history");
    }
    const projection = readWorkspaceProjection(configuration, result.checkpoint);
    this.rawDocument = encodeBlindBytes(projection.document);
    this.authorizations = projection.proofs;
    this.workspaceCheckpoint = { revision: crypto.randomUUID(), configuration, bytes: result.checkpoint };
    this.historyUsage = projection.usage;
    return result;
  }

  private mergeWorkspaceApproval(document: Uint8Array, proofs: WorkspaceChangeAuthorization[]): void {
    const saved = this.workspaceCheckpoint;
    if (!saved?.configuration) throw new AutomationAdmissionCheckpointUnavailable();
    const config = JSON.parse(saved.configuration) as Record<string, unknown>;
    config.localAccessEpoch = this.grant.payload.accessEpoch;
    const configuration = JSON.stringify(config);
    const { currentOwner, currentEpoch: _currentEpoch, ...controls } = this.authority;
    const inspected = JSON.parse(evaluateWorkspace(saved.configuration, "null", saved.bytes,
      '{"type":"inspectAuthority"}', Date.now())) as { authority?: WorkspaceWriteAuthorityEvidence; rejection?: string | null };
    if (inspected.rejection || !inspected.authority) throw new Error(inspected.rejection ?? "Renewal checkpoint authority is unavailable");
    const authority = canonicalizeJson(inspected.authority) === canonicalizeJson(this.authority)
      ? { checkpoint: saved.bytes, rejection: null, reviewPending: false }
      : JSON.parse(evaluateWorkspace(configuration, "null", saved.bytes,
        JSON.stringify({ type: "dispatch", event: { type: "authority", snapshot: { ...controls, workspaceId: this.workspaceId,
          expectedCurrentOwner: currentOwner, document: [] } } }), Date.now())) as {
            checkpoint: string; rejection?: string | null; reviewPending?: boolean;
          };
    if (authority.rejection || authority.reviewPending) throw new Error(authority.rejection ?? "Renewal authority requires review");
    const current = readWorkspaceProjection(configuration, authority.checkpoint);
    const localDoc = Automerge.load<WorkspaceDocumentV2>(current.document);
    const incomingDoc = Automerge.load<WorkspaceDocumentV2>(document);
    let alreadyAdmitted: boolean;
    try {
      const retainedProofs = new Set(current.proofs.map(proof => canonicalizeJson(proof)));
      alreadyAdmitted = Automerge.hasHeads(localDoc, Automerge.getHeads(incomingDoc)) &&
        proofs.every(proof => retainedProofs.has(canonicalizeJson(proof)));
    } finally { Automerge.free(localDoc); Automerge.free(incomingDoc); }
    const merged = alreadyAdmitted ? { checkpoint: authority.checkpoint, rejection: null, reviewPending: false }
      : JSON.parse(evaluateWorkspace(configuration, "null", authority.checkpoint,
        JSON.stringify({ type: "mergeSignedHistory", document: Array.from(document), proofs }), Date.now())) as {
          checkpoint: string; rejection?: string | null; reviewPending?: boolean;
        };
    if (merged.rejection || merged.reviewPending) throw new Error(merged.rejection ?? "Renewal history requires review");
    const projection = alreadyAdmitted ? current : readWorkspaceProjection(configuration, merged.checkpoint);
    this.rawDocument = encodeBlindBytes(projection.document);
    this.authorizations = projection.proofs;
    this.workspaceCheckpoint = { revision: crypto.randomUUID(), configuration, bytes: merged.checkpoint };
    this.historyUsage = projection.usage;
  }

  private async commitAuthoredChange(changes: Uint8Array[], hash: string): Promise<void> {
    const checkpoint = this.workspaceCheckpoint;
    if (!checkpoint?.configuration || changes.length !== 1 || Automerge.decodeChange(changes[0]!).hash !== hash) {
      throw new Error("Automation command requires one change and an admitted checkpoint");
    }
    if (historyBudgetExceeded(this.historyUsage)) throw new Error("Archive older history before authoring automation changes");
    const context = await this.executionSigningContext("workspace-changes", { workspaceId: this.workspaceId });
    const evidence = signingEvidence(context);
    const signed = await signWithContext(context, { kind: "workspace-changes" as const, version: 1 as const,
      workspaceId: this.workspaceId, hashes: [hash], personId: this.profile.identity.personId,
      deviceId: this.profile.device.deviceId });
    const automationOperation = isStandingGrant(this.grant)
      ? await (await this.credentials()).attest({ kind: "workspace-changes", signature: signed.signature }) : undefined;
    const proof = { signed, publicKey: evidence.identity.publicKey, certificates: evidence.certificates,
      grant: this.grant, ownerPublicKey: this.authority.currentOwner.publicKey,
      ownerCertificates: this.authority.currentOwner.certificates, ...(automationOperation ? { automationOperation } : {}) };
    const result = JSON.parse(evaluateWorkspace(checkpoint.configuration, "null", checkpoint.bytes,
      JSON.stringify({ type: "commitSignedChange", change: Array.from(changes[0]!), proof }), Date.now())) as {
        checkpoint: string; rejection?: string | null;
      };
    if (result.rejection) throw new Error(result.rejection);
    const projection = readWorkspaceProjection(checkpoint.configuration, result.checkpoint);
    this.rawDocument = encodeBlindBytes(projection.document);
    this.authorizations = projection.proofs;
    this.workspaceCheckpoint = { ...checkpoint, revision: crypto.randomUUID(), bytes: result.checkpoint };
    this.historyUsage = projection.usage;
    this.contentRevision = crypto.randomUUID();
  }


}

function assertStandingUpgrade(prior: SerializedReplica, packet: ReplicaActivationPacket): void {
  if (!prior.blind || !packet.blind || isStandingGrant(prior.grant) || isMembershipGrant(prior.grant) || !isStandingGrant(packet.grant)) {
    throw new Error("Invalid automation access upgrade");
  }
  const { expiresAt: _expiry, ...previousScope } = prior.grant.payload.automation!;
  const { service: _service, ...nextScope } = packet.grant.payload.automation;
  const { scope: previousDefinitionScope, ...previousDefinition } = prior.definition!.payload;
  const { scope: nextDefinitionScope, ...nextDefinition } = packet.definition!.payload;
  if (canonicalizeJson(previousScope) !== canonicalizeJson(nextScope) ||
      canonicalizeJson(previousDefinition) !== canonicalizeJson(nextDefinition) ||
      previousDefinitionScope.boardId !== nextDefinitionScope.boardId ||
      prior.blind.scopeId !== packet.blind.scopeId ||
      prior.blind.servicePublicKey !== packet.blind.servicePublicKey ||
      canonicalizeJson(parseReplicaContentKeys(prior.blind)) !== canonicalizeJson(parseReplicaContentKeys(packet.blind))) {
    throw new Error("Service access upgrade must preserve the existing board permissions and storage");
  }
}

async function validateActivation(packet: ReplicaActivationPacket, profile: LocalProfile): Promise<WorkspaceWriteAuthorityEvidence> {
  if (!packet || ![1, 2].includes(packet.version) || (!packet.blind && !packet.mesh) ||
    !packet.workspaceId || !packet.grant?.payload || packet.grant.payload.role !== "automation" ||
    packet.grant.payload.workspaceId !== packet.workspaceId || packet.grant.payload.personId !== profile.identity.personId) {
    throw new Error("Automation activation packet is invalid");
  }
  if (packet.blind) validateStorageConfig(packet.blind, packet.workspaceId);
  validateBindings(packet.bindings, packet.grant.payload.automation);
  parseOpaqueChat(packet.initial.chat);
  const authority = packet.initial.authorization.authority;
  const owner = authority.currentOwner;
  if (!owner?.personId || !owner.publicKey || await publicKeyId(owner.publicKey) !== owner.personId) {
    throw new Error("Current workspace owner is not bound to its public key");
  }
  const grant = packet.grant;
  if (packet.mesh && !isMembershipGrant(grant) || isMembershipGrant(grant) && !packet.mesh && !packet.blind) {
    throw new Error("Mesh membership requires its workspace connection");
  }
  if (grant.payload.accessEpoch !== authority.currentEpoch || (automationGrantExpiry(grant) ?? Infinity) <= Date.now()) {
    throw new Error("Automation grant epoch or expiry is invalid");
  }
  await verifyExecutionGrant(grant, packet.workspaceId, profile.identity.personId, owner, packet.blind, packet.definition);
  if (packet.version === 2 && !packet.definition || packet.version === 1 && packet.definition) {
    throw new Error("Automation activation version does not match its type contract");
  }
  if (grant.payload.automation!.version === 2 && !packet.definition) throw new Error("Source scope v2 requires its signed type contract");
  if (packet.definition) await validateDefinitionProof(packet.definition, packet.workspaceId, grant, owner);
  return packet.initial.history ? mergeAuthority(authority, null) : prepareAuthority(authority, null, decodeBlindBytes(packet.initial.document), packet.workspaceId);
}

function validateBindings(bindings: AutomationReplicaBindings, scope?: AutomationGrantScope | StandingAutomationGrantScope | AutomationMembershipScope): void {
  if (!isJobIntake(bindings)) {
    if (!scope || !("membership" in scope) ||
        canonicalizeJson(bindings) !== canonicalizeJson({ boardId: scope.boardId, columns: scope.columns, fieldIds: {} })) {
      throw new Error("Invalid private task scope bindings");
    }
    return;
  }
  if (!scope || bindings.boardId !== scope.boardId || canonicalizeJson(bindings.columns) !== canonicalizeJson(scope.columns)) {
    throw new Error("Automation field and board bindings differ from the signed scope");
  }
  const fieldIds = Object.values(bindings.fieldIds);
  if (fieldIds.some(field => typeof field !== "string" || !field) || new Set(fieldIds).size !== fieldIds.length ||
    canonicalizeJson([...fieldIds].sort()) !== canonicalizeJson([...scope.fieldIds].sort())) {
    throw new Error("Automation fields differ from the signed scope");
  }
}

async function parseManagementReplica(serialized: string, persist: unknown): Promise<SerializedReplica> {
  await initializeAutomerge();
  if (!persist) throw new Error("Automation management requires durable replica persistence");
  if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
  return JSON.parse(serialized) as SerializedReplica;
}

async function validateRestoredCheckpoint(value: SerializedReplica, profile: LocalProfile): Promise<void> {
  const checkpoint = value.workspaceCheckpoint;
  if (!checkpoint?.configuration) throw new AutomationAdmissionCheckpointUnavailable();
  const config = JSON.parse(checkpoint.configuration) as { localPerson?: string; localDevice?: string; localAccessEpoch?: number; mirror?: unknown };
  if (profile.device.publicKey !== profile.certificate.payload.devicePublicKey ||
      canonicalizeJson(config.mirror ?? null) !== canonicalizeJson(mirrorScope(value.blind) ?? null)) {
    throw new Error("Automation checkpoint credentials changed");
  }
  if (config.localPerson !== profile.identity.personId || config.localDevice !== profile.device.deviceId ||
      config.localAccessEpoch !== value.grant.payload.accessEpoch) throw new Error("Automation checkpoint identity differs from its grant");
  const projection = readWorkspaceProjection(checkpoint.configuration, checkpoint.bytes);
  if (canonicalizeJson(projection.authority) !== canonicalizeJson(value.authority)) {
    throw new Error("Automation checkpoint authority differs from its retained evidence");
  }
  value.historyUsage = projection.usage;
  if (encodeBlindBytes(projection.document) !== value.rawDocument || canonicalizeJson(projection.proofs) !== canonicalizeJson(value.authorizations)) {
    throw new Error("Automation checkpoint differs from its retained document or authorizations");
  }
  const hashes = new Set(projection.proofs.flatMap(proof => proof.signed.payload.hashes));
  for (const event of Object.values(value.applied)) {
    if (event.changeHash && !hashes.has(event.changeHash)) throw new Error("Automation event is not present in the admitted checkpoint");
  }
}

function validateSerializedShape(value: SerializedReplica, profile: LocalProfile, purpose: "restore" | "renewal" | "management"): void {
  if (!value || value.version !== 6 || (!value.blind && !value.mesh) || "pending" in value || "replication" in value ||
    value.grant?.payload?.role !== "automation" || value.grant.payload.personId !== profile.identity.personId ||
    !value.rawDocument || !Array.isArray(value.authorizations) || !value.authority || !value.applied || typeof value.applied !== "object") {
    throw new Error("Serialized automation replica is invalid");
  }
  if (value.blind) validateStorageConfig(value.blind, value.workspaceId);
  const baselineId = value.history ? historyBaselineId(value.history.wire) : null;
  if (!parseActiveHistoryUsage(value.historyUsage, baselineId)) throw new Error("Worker active history progress is invalid");
  if (value.tombstoned !== undefined && value.tombstoned !== true) throw new Error("Serialized automation contract version is invalid");
  if (value.grant.payload.automation?.version === 2 && !value.definition) throw new Error("Serialized source scope v2 requires its signed type contract");
  validateBindings(value.bindings, value.grant.payload.automation);
  if (value.mesh && !isMembershipGrant(value.grant)) throw new Error("Serialized Mesh membership connection is invalid");
  if (value.workspaceCheckpoint && (typeof value.workspaceCheckpoint.bytes !== "string" ||
      typeof value.workspaceCheckpoint.revision !== "string" || !value.workspaceCheckpoint.bytes ||
      value.workspaceCheckpoint.configuration !== undefined && typeof value.workspaceCheckpoint.configuration !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(value.workspaceCheckpoint.revision))) {
    throw new Error("Serialized workspace checkpoint is invalid");
  }
  if (value.retainedStorage && (!value.mesh || !value.blind || value.retainedStorage !== true)) {
    throw new Error("Retained storage requires a direct Mesh connection");
  }
  if (purpose === "restore" && (automationGrantExpiry(value.grant) ?? Infinity) <= Date.now()) {
    throw new LegacyAutomationAccessError("Serialized automation authority is invalid or expired");
  }
}

async function validateSerializedGrant(value: SerializedReplica, profile: LocalProfile,
  purpose: "restore" | "renewal" | "management", epoch: number): Promise<void> {
  const owner = purpose === "restore" ? value.authority.currentOwner : issuerAtAdmittedEpoch(value.authority, epoch);
  if (!owner?.personId || !owner.publicKey || await publicKeyId(owner.publicKey) !== owner.personId ||
    purpose === "restore" && value.grant.payload.accessEpoch !== value.authority.currentEpoch) {
    throw new Error("Serialized automation authority is invalid or expired");
  }
  await verifyExecutionGrant(value.grant, value.workspaceId, profile.identity.personId, owner, value.blind, value.definition);
  if (value.definition) await validateDefinitionProof(value.definition, value.workspaceId, value.grant, owner);
}

async function validateSerialized(value: SerializedReplica, profile: LocalProfile,
  purpose: "restore" | "renewal" | "management"): Promise<void> {
  validateSerializedShape(value, profile, purpose);
  const epoch = value.grant.payload.accessEpoch;
  if (typeof epoch !== "number") throw new Error("Serialized automation grant epoch is missing");
  await validateRestoredCheckpoint(value, profile);
  await validateSerializedGrant(value, profile, purpose, epoch);
}

async function verifyExecutionGrant(grant: AutomationExecutionGrant, workspaceId: string, personId: string,
  owner: WorkspaceWriteAuthorityEvidence["currentOwner"], blind: BlindReplicaConfig | undefined, definition?: SignedEnvelope<AutomationDefinition>) {
  if (isStandingGrant(grant)) {
    const { service } = parseStandingAutomationGrantScope(grant.payload.automation);
    if (!blind || blind.readToken !== "" || blind.writeToken !== "" ||
      service.definitionId !== definition?.payload.id || service.issuerKeyId !== await publicKeyId(blind.servicePublicKey)) {
      throw new Error("Standing automation approval does not match the definition and Rusty issuer");
    }
    WasmStateCore.verifyAutomationServiceApproval(grant, workspaceId, personId, owner);
  } else {
    if (isMembershipGrant(grant) && parseAutomationMembershipScope(grant.payload.automation).membership.definitionId !== definition?.payload.id) {
      throw new Error("Mesh membership does not match the automation definition");
    }
    if (isMembershipGrant(grant) && blind && (blind.readToken || blind.writeToken)) {
      throw new Error("Automation storage requires device-scoped credentials");
    }
    if (WasmStateCore.verifyWorkspaceGrant(grant, workspaceId, personId, owner) !== "automation") {
      throw new Error("Owner did not authorize this automation identity");
    }
  }
}

function validateStorageConfig(blind: BlindReplicaConfig, workspaceId: string) {
  if (blind.workspaceId !== workspaceId || blind.keyEpoch < 1 || !blind.scopeId ||
      !Number.isSafeInteger(blind.cursor) || blind.cursor < 0 ||
      (blind.lastUploaded !== "" && !/^[A-Za-z0-9_-]{43}$/.test(blind.lastUploaded))) {
    throw new Error("Blind replica configuration is invalid");
  }
  return parseReplicaContentKeys(blind);
}

async function validateDefinitionProof(definition: SignedEnvelope<AutomationDefinition>, workspaceId: string,
  grant: AutomationExecutionGrant, owner: WorkspaceWriteAuthorityEvidence["currentOwner"]): Promise<void> {
  assertAutomationScopeType(definition.payload, grant.payload.automation!);
  await verifyAutomationDefinition(definition, { workspaceId, boardId: grant.payload.automation!.boardId,
    grantId: grant.payload.grantId, signerKeyId: grant.signerKeyId }, owner);
}

function prepareAuthority(incoming: WorkspaceWriteAuthorityEvidence, known: WorkspaceWriteAuthorityEvidence | null,
  documentBytes: Uint8Array, workspaceId: string): WorkspaceWriteAuthorityEvidence {
  const document = Automerge.load<WorkspaceDocumentV2>(documentBytes);
  try {
    if (document.id !== workspaceId) throw new Error("Automation snapshot workspace mismatch");
    return WasmStateCore.prepareWriteEvidence({ incoming, known, records: retainedOwnerEvidence(incoming, known), genesisPersonId: document.ownerPersonId,
      remoteOwnerPersonId: document.ownerPersonId }) as WorkspaceWriteAuthorityEvidence;
  } finally { Automerge.free(document); }
}

function mergeAuthority(incoming: WorkspaceWriteAuthorityEvidence, known: WorkspaceWriteAuthorityEvidence | null): WorkspaceWriteAuthorityEvidence {
  return WasmStateCore.prepareWriteEvidence({ incoming, known, records: retainedOwnerEvidence(incoming, known), genesisPersonId: incoming.genesisOwner.personId,
    remoteOwnerPersonId: incoming.currentOwner.personId }) as WorkspaceWriteAuthorityEvidence;
}

function retainedOwnerEvidence(incoming: WorkspaceWriteAuthorityEvidence, known: WorkspaceWriteAuthorityEvidence | null) {
  return (known ? [incoming.currentOwner, known.currentOwner] : [incoming.currentOwner])
    .map(owner => ({ ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates }));
}

function mirrorScope(storage?: BlindReplicaConfig) {
  return storage && { scopeId: storage.scopeId, keyEpoch: storage.keyEpoch,
      servicePublicKey: storage.servicePublicKey, policyRevision: storage.policyRevision, key: Array.from(decodeBlindBytes(storage.contentKey)), history: {
        ...Object.fromEntries(Object.entries(storage.historicalContentKeys ?? {}).map(([epoch, key]) => [epoch, [Array.from(decodeBlindBytes(key))]])),
        ...Object.fromEntries(Object.entries(storage.historicalContentKeyVariants ?? {}).map(([epoch, keys]) => [epoch, keys.map(key => Array.from(decodeBlindBytes(key)))])),
      } };
}

function hasPendingMirrorWrites(checkpoint: SerializedReplica["workspaceCheckpoint"]) {
  if (!checkpoint?.configuration) throw new AutomationAdmissionCheckpointUnavailable();
  const result = JSON.parse(evaluateWorkspace(checkpoint.configuration, "null", checkpoint.bytes,
    '{"type":"inspect","metadataOnly":true}', Date.now()));
  if (result.rejection) throw new Error(result.rejection);
  return Boolean(result.mirror?.hasPendingWrites);
}

function bindMirror(checkpoint: SerializedReplica["workspaceCheckpoint"], storage: BlindReplicaConfig) {
  if (!checkpoint?.configuration) throw new AutomationAdmissionCheckpointUnavailable();
  const config = JSON.parse(checkpoint.configuration) as { mirror?: ReturnType<typeof mirrorScope> };
  const configuration = JSON.stringify({ ...config, mirror: mirrorScope(storage) });
  if (configuration === checkpoint.configuration) return checkpoint;
  let bytes = checkpoint.bytes;
  if (config.mirror && storage.keyEpoch > config.mirror.keyEpoch) {
    const event = { type: "mirrorRekey", previousEpoch: config.mirror.keyEpoch, send: true };
    const result = JSON.parse(evaluateWorkspace(configuration, "null", bytes, JSON.stringify({ type: "dispatch", event }), Date.now()));
    if (result.rejection) throw new Error(result.rejection);
    bytes = result.checkpoint;
  }
  return { revision: crypto.randomUUID(), configuration, bytes };
}

function readWorkspaceProjection(configuration: string, checkpoint: string) {
  let result: {
    editorDocument?: number[]; editorProofs?: WorkspaceChangeAuthorization[]; rejection?: string | null; reviewPending?: boolean;
    authority?: WorkspaceWriteAuthorityEvidence; departure?: { state?: string } | null; historyPressure?: ActiveHistoryUsage;
  };
  try {
    result = JSON.parse(evaluateWorkspace(configuration, "null", checkpoint,
      '{"type":"inspectEditorEvidence","includeMetadata":true}', Date.now()));
  } catch { throw new AutomationAdmissionCheckpointUnavailable(); }
  if (result.rejection) throw new Error(result.rejection);
  if (result.reviewPending) throw new Error(pendingReviewMessage);
  if (result.departure?.state === "completed") throw new Error("Automation cannot initiate workspace departure");
  if (!result.editorDocument || !result.editorProofs || !result.authority) throw new Error("Automation checkpoint has no admitted projection");
  const usage = parseActiveHistoryUsage(result.historyPressure, result.historyPressure?.baselineId ?? null);
  if (!usage) throw new Error("Workspace history pressure is unavailable");
  return { document: Uint8Array.from(result.editorDocument), proofs: result.editorProofs, authority: result.authority, usage };
}

function readWorkspaceHistory(configuration: string, checkpoint: string): OwnerHistorySnapshot {
  const result = JSON.parse(evaluateWorkspace(configuration, "null", checkpoint, '{"type":"inspectHistoryLineage"}', Date.now())) as {
    historyLineage?: Array<{ signed: string; document: string; objects: Record<string, string> }>; rejection?: string | null;
  };
  if (result.rejection) throw new Error(result.rejection);
  const latest = result.historyLineage?.at(-1);
  if (!latest) throw new Error("Workspace archive lineage is unavailable");
  return parseOwnerHistorySnapshot({ signedJson: latest.signed, document: latest.document,
    proofs: Object.entries(latest.objects).map(([objectId, bytes]) => ({ objectId, bytes })) });
}

function parseOpaqueChat(value: unknown): OpaqueChatBatch | null {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Chat snapshot is invalid");
  const chat = value as Partial<OpaqueChatBatch>;
  if ((chat.version !== 1 && chat.version !== 2) || !Array.isArray(chat.messages) || !Array.isArray(chat.profiles) ||
    (chat.typing !== undefined && !Array.isArray(chat.typing)) || chat.messages.length > 2_000 || chat.profiles.length > 512 ||
    (chat.typing?.length ?? 0) > 512 ||
    (chat.capabilities !== undefined && (!Array.isArray(chat.capabilities) || chat.capabilities.length > 16 ||
      chat.capabilities.some(capability => typeof capability !== "string" || capability.length > 64))) ||
    (chat.upgradeRequired !== undefined && typeof chat.upgradeRequired !== "boolean")) {
    throw new Error("Chat snapshot is invalid");
  }
  const normalized: OpaqueChatBatch = { version: chat.version, messages: [...chat.messages], profiles: [...chat.profiles],
    typing: [...(chat.typing ?? [])], ...(chat.capabilities ? { capabilities: [...chat.capabilities] } : {}),
    ...(chat.upgradeRequired === undefined ? {} : { upgradeRequired: chat.upgradeRequired }) };
  for (const records of [normalized.messages, normalized.profiles, normalized.typing]) {
    for (const record of records) {
      const signature = opaqueChatSignature(record);
      if (!signature) throw new Error("Chat snapshot contains an unsigned record");
    }
  }
  if (new TextEncoder().encode(JSON.stringify(normalized)).byteLength > 8 * 1024 * 1024) {
    throw new Error("Chat snapshot exceeds the size limit");
  }
  return normalized;
}

function mergeOpaqueChat(leftInput: unknown, rightInput: unknown): OpaqueChatBatch | null {
  const left = parseOpaqueChat(leftInput);
  const right = parseOpaqueChat(rightInput);
  if (!left) return right;
  if (!right) return left;
  const mergeRecords = (a: unknown[], b: unknown[]) => {
    const records = new Map<string, unknown>();
    for (const record of [...a, ...b]) records.set(opaqueChatSignature(record), record);
    return [...records.values()];
  };
  return parseOpaqueChat({ version: left.version === 2 || right.version === 2 ? 2 : 1,
    capabilities: [...new Set([...(left.capabilities ?? []), ...(right.capabilities ?? [])])],
    upgradeRequired: left.upgradeRequired === true || right.upgradeRequired === true,
    messages: mergeRecords(left.messages, right.messages), profiles: mergeRecords(left.profiles, right.profiles),
    typing: mergeRecords(left.typing, right.typing) });
}

function opaqueChatSignature(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as { signed?: { signature?: unknown; signerKeyId?: unknown; payload?: unknown };
    publicKey?: unknown; certificates?: unknown; authority?: unknown };
  const payload = record.signed?.payload;
  return typeof record.signed?.signature === "string" && record.signed.signature.length > 0 &&
    record.signed.signature.length <= 512 && typeof record.signed.signerKeyId === "string" &&
    record.signed.signerKeyId.length > 0 && record.signed.signerKeyId.length <= 256 &&
    typeof record.publicKey === "string" && Array.isArray(record.certificates) &&
    Boolean(record.authority && typeof record.authority === "object") && Boolean(payload && typeof payload === "object")
    ? record.signed.signature : "";
}

function belongsToBoard(document: WorkspaceDocumentV2, itemId: string, boardId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = itemId;
  while (current && !seen.has(current)) {
    if (current === boardId) return true;
    seen.add(current);
    current = document.entities[current]?.placement.parentId ?? null;
  }
  return false;
}

function stringValue(value: unknown): string { return typeof value === "string" ? value : ""; }

function actorIdForProfile(profile: LocalProfile): string {
  return [...decodeBlindBytes(profile.device.deviceId)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || new TextEncoder().encode(value).byteLength > 8_000) {
    throw new TypeError(`${field} is required and must be bounded text`);
  }
  return value.trim();
}

async function deterministicCardId(eventId: string): Promise<string> {
  if (typeof eventId !== "string" || !eventId.trim() || eventId.length > 256) throw new TypeError("Automation event ID is invalid");
  return `automation-${(await sha256Base64Url(new TextEncoder().encode(eventId))).slice(0, 32)}`;
}
