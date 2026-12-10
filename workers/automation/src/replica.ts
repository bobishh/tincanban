import { emptyEmployeeProfile, type EmployeeProfile } from "./jobPriority";
import { vacancyUrl } from "./vacancyIdentity";
import { ownerLeadComments } from "./leadDiscussion";
import { workspaceChatRoomId } from "../../../src/domain/workspaceChatRoom";
import * as Automerge from "@automerge/automerge/slim";
import type { Context } from "@opentelemetry/api";
import automergeWasm from "@automerge/automerge/automerge.wasm";
import wasmModule from "../../../src/vendor/browser-policy/tincanban_browser_policy_bg.wasm";
import { evaluateWorkspace, initSync, WasmStateCore, WasmTincanbanAdmission,
  type WasmVerifiedReceivedHistoryBaseline } from "../../../src/vendor/browser-policy/tincanban_browser_policy.js";
import { computeWorkspaceAdmission, type IncomingAuthorizationBundle, type WorkspaceAdmissionResult, type WorkspaceWriteAuthorityEvidence,
  mergeAttachmentLocators, parseAttachmentLocators, legacyHistoryReader, parseStorageHistorySnapshot,
  type WorkspaceAdmissionSource,
  ownerHistorySnapshotRouting, type AttachmentLocator, type WorkspaceHistorySnapshot,
  type OwnerHistorySnapshot, type WorkspaceChangeAuthorization } from "../../../src/product-replica";
import { importWorkspaceHistory } from "../../../src/product-replica/workspaceHistoryImport";
import { authorityCertificateEvidence, mergeAuthorizationRecords } from "../../../src/product-replica/workspaceAuthorizationRecords";
import { admissionAuthorityIdentity, extendAutomationAdmission } from "../../../src/product-replica/workspaceAdmission";
import { admitHistoricalAutomationAuthority, issuerAtAdmittedEpoch } from "../../../src/product-replica/historicalAutomationAuthority";
import { executeOwnedCommand } from "../../../src/domain/commands";
import { canonicalizeJson, publicKeyId, sha256Base64Url, type SignedEnvelope } from "../../../src/domain/identityCrypto";
import type { LocalProfile } from "../../../src/domain/identity";
import { parseAutomationDefinition, type AutomationDefinition } from "../../../src/domain/automationContract";
import { verifyAutomationDefinition } from "../../../src/domain/automationDefinitionProof";
import { automationEntityId, automationLifecycle, type AutomationDesiredState } from "../../../src/domain/automationLifecycle";
import { parseAutomationApproval } from "../../../src/domain/automationApproval";
import { parseAutomationMeshConnection, type AutomationMeshConnection } from "../../../src/domain/automationMeshConnection";
import { BrowserWorkspaceRuntime, type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace";
import { createLocalRootIdentityAuthorityView, emptyIdentityProfileState, signEnvelope } from "@meta-uber/mesh-identity";
import { parseAutomationMembershipScope, parseStandingAutomationGrantScope,
  type AutomationMembershipGrant, type AutomationMembershipScope,
  type StandingAutomationGrantScope, type StandingAutomationWorkspaceGrant } from "../../../src/product-replica/automationGrant";
import { publishRustyIdentityAuthorityView, readRustyIdentityAuthorityStatus } from "@meta-uber/mesh-replication/rusty-identity-authority";
import { createRustyAutomationCredentials, RustyAutomationAccessError,
  type RustyAutomationCredential } from "@meta-uber/mesh-replication/rusty-automation-credentials";
import { itemWorkflow, workflowColumnId } from "../../../src/domain/archive";
import { hasEntityKind, isItem, type AutomationGrantScope, type WorkspaceDocumentV2, type WorkspaceGrant } from "../../../src/domain/model";
import { rustyHash as blindHash, downloadRustyObject as downloadBlindObject, inventoryRustyObjects as inventoryBlindObjects,
  uploadRustyObject as uploadBlindObject, verifyRustyStorageReceipt as verifyBlindReceipt,
  decodeBlindBytes, decryptBlindObject, encodeBlindBytes, encryptBlindObject,
  type RustyReplicaAccess as BlindAccess, type RustyStorageReceipt as BlindReceipt, type BlindObject, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica";
import type { BlindReplicaConfig } from "../../../src/product-replica";
import { ReplicaEngine, emptyReplicaState, parseReplicaState, type ReplicaState } from "@meta-uber/mesh-replication/replica-engine";
import { readWorkspaceReplicaSnapshot, prepareWorkspaceReplicaDelta, type WorkspaceDeltaBase,
  type WorkspaceReplicaSnapshot } from "./legacyWorkspaceReplicaPayload";
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote";
import { captureApplicationSource } from "./applicationSourceCapture";
import type { JobPageResult } from "./extraction";
import { emailNoteText, type ForwardedMail } from "./email";
import { readApplicationSourceData, type ApplicationSourceData } from "../../../src/domain/applicationSourceData";
import { parseApplicationBindingProof, verifyApplicationBinding, type ApplicationBindingExpected,
  type ApplicationBindingPayload, type ApplicationBindingProof } from "../../../src/domain/applicationBinding";
import { resolveSigningContext, signingEvidence, signWithContext } from "../../../src/domain/signingContext";
import { parseAutomationObservationProof, type AutomationObservationProof } from "../../../src/domain/automationProtocol";
import type { ApplicationReviewOption } from "../../../src/domain/applicationReviewData";
import { assertRetainsReplicaContentKeys, openWithReplicaContentKeys, parseReplicaContentKeys } from "../../../src/domain/replicaContentKeys";
import { parseReplicaConfig } from "../../../src/domain/replicaConfig";
import { assertWorkerHistoryCoversHeads, receiveWorkerHistoryBasis, restoreWorkerHistoryBasis, validateWorkerHistoryAuthority,
  type StoredWorkerHistoryBasis } from "./historyBaseline";
import { deliverPublicBoard } from "../../../src/public/publicDelivery";
import { automationPublicProjection } from "./publicBoardDelivery";
import { automationDiagnosticContext, automationPublicDeliveryHttp, automationTelemetry, recordAutomationException, withAutomationSpan } from "./telemetry";
import { openReplicaAdmission, sealReplicaAdmission, type ReplicaAdmissionCache } from "./replicaAdmissionCache";
import { automationMirrorScope, automationWorkspaceAuthority, queueAutomationChanges, readAutomationWorkspace } from "./automationWorkspaceJournal";

initSync({ module: wasmModule });

let automergeReady: Promise<void> | undefined;

function initializeAutomerge(): Promise<void> {
  return (automergeReady ??= Automerge.initializeWasm(automergeWasm as unknown as Uint8Array));
}


const maximumSnapshotBytes = 16 * 1024 * 1024 - 16;


function automationStorageBinding(workspaceId: string, blind: BlindReplicaConfig): string {
  const keys = parseReplicaContentKeys(blind);
  const fields: unknown[] = [workspaceId, blind.origin, blind.scopeId, keys.keyEpoch, blind.policyRevision,
    blind.servicePublicKey, blind.readToken, blind.writeToken, keys.contentKey];
  if (keys.historicalContentKeys) fields.push({ historicalContentKeys: keys.historicalContentKeys });
  if (keys.historicalContentKeyVariants) fields.push({ historicalContentKeyVariants: keys.historicalContentKeyVariants });
  return canonicalizeJson(fields);
}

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

export type AutomationReplicaBindings = {
  boardId: string;
  columns: AutomationGrantScope["columns"];
  fieldIds: AutomationFieldBindings;
};

export type AutomationInitialSnapshot = {
  document: string;
  history?: WorkspaceHistorySnapshot;
  scopeAuthoritySnapshot?: unknown;
  authorization: IncomingAuthorizationBundle;
  chat?: unknown;
  attachments?: unknown;
};

export type ReplicaTransport = {
  inventory: typeof inventoryBlindObjects;
  download: typeof downloadBlindObject;
  upload: (access: BlindAccess, object: BlindObject, requestId?: string, observedSequence?: number, fetcher?: RustyFetch) => Promise<BlindReceipt>;
  publicDelivery?: typeof deliverPublicBoard;
  receiptVerified?: (receipt: BlindReceipt, object: BlindObject, requestId: string,
    includedEvents: Readonly<Record<string, { changeHash?: string }>>) => Promise<void>;
  mesh?: AutomationMeshPort;
  meshReceiptVerified?: (receipt: AutomationMeshReceipt, includedEvents: Readonly<Record<string, AppliedEvent>>) => Promise<void>;
};

type AutomationMeshReceipt = { kind: "mesh-workspace-delivery"; peerDeviceId: string; snapshotHash: string };
export type AutomationMeshStore = {
  checkpoint: WorkspaceCheckpointStore;
  read(): Promise<Uint8Array>;
  readProofs(): Promise<WorkspaceChangeAuthorization[]>;
  baselineId?: string;
  applyProjection(document: Uint8Array, proofs: unknown[], authority: WorkspaceWriteAuthorityEvidence, history?: OwnerHistorySnapshot): Promise<void>;
  ensureCurrent(): void;
  readChat?(): Promise<unknown>;
  mergeChat?(chat: unknown): Promise<void>;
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
  publish(): Promise<AutomationMeshReceipt>;
}) => Promise<T>) => Promise<T>;

export type AutomationManagementInspector = {
  pull: (guard: () => Promise<void>) => Promise<void>;
  renew: (packet: ReplicaActivationPacket, origin: string, adoptLegacy: boolean) => Promise<AutomationReplica>;
  drainPending: (guard: () => Promise<void>) => Promise<void>;
  rotateStorageCredentials: (nextBlind: BlindReplicaConfig, persist: (serialized: string) => Promise<void>,
    guard: () => void | Promise<void>) => Promise<AutomationManagementInspector>;
  prepareHistory: (snapshot: unknown, guard: () => Promise<void>) => Promise<string[]>;
  verifyHistory: (baselineId: string, sourceHeads: string[], guard: () => Promise<void>) => Promise<void>;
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
  workspaceMirror?: true;
  version: 1 | 2;
  definition?: SignedEnvelope<AutomationDefinition>;
  workspaceId: string;
  blind: BlindReplicaConfig;
  mesh?: AutomationMeshConnection;
  grant: AutomationExecutionGrant;
  bindings: AutomationReplicaBindings;
  initial: AutomationInitialSnapshot;
  /** Durable Object callback; awaited before any outbound network upload. */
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

type AppliedEvent = ({ kind: "lead"; cardId: string; existing?: boolean } | { kind: "move"; cardId: string; columnId: string }
  | { kind: "note"; cardId: string }) & { changeHash?: string; messageIds?: string[] };
type ActiveHistoryUsage = { baselineId: string | null; admittedChanges: number; encodedBytes: number };
const activeHistoryChangeLimit = 512;
const activeHistoryByteLimit = 4 * 1024 * 1024;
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
function countChanges(changes: Uint8Array[], baselineId: string | null): ActiveHistoryUsage {
  return { baselineId, admittedChanges: Math.min(activeHistoryChangeLimit, changes.length),
    encodedBytes: Math.min(activeHistoryByteLimit, changes.reduce((total, change) => total + change.byteLength, 0)) };
}
function historyBudgetExceeded(value: ActiveHistoryUsage): boolean {
  return value.admittedChanges >= activeHistoryChangeLimit || value.encodedBytes >= activeHistoryByteLimit;
}
function receivedHistoryUsage(current: ActiveHistoryUsage, changes: Uint8Array[]): ActiveHistoryUsage {
  return { baselineId: current.baselineId,
    admittedChanges: Math.min(activeHistoryChangeLimit, current.admittedChanges + changes.length),
    encodedBytes: Math.min(activeHistoryByteLimit, current.encodedBytes + changes.reduce((total, change) => total + change.byteLength, 0)) };
}
function ensureHistoryBudget(current: ActiveHistoryUsage, changes: Uint8Array[]): ActiveHistoryUsage {
  const addedBytes = changes.reduce((total, change) => total + change.byteLength, 0);
  const admittedChanges = current.admittedChanges + changes.length;
  const encodedBytes = current.encodedBytes + addedBytes;
  if (admittedChanges > activeHistoryChangeLimit || encodedBytes > activeHistoryByteLimit) {
    throw new Error("Archive older history before this automation can add more changes");
  }
  return { baselineId: current.baselineId, admittedChanges, encodedBytes };
}
function measureInitialHistoryUsage(documentBytes: Uint8Array, baselineBytes?: Uint8Array, baselineId: string | null = null): ActiveHistoryUsage {
  const document = Automerge.load<WorkspaceDocumentV2>(documentBytes);
  try {
    if (!baselineBytes) return countChanges(Automerge.getAllChanges(document), null);
    const baseline = Automerge.load<WorkspaceDocumentV2>(baselineBytes);
    try { return countChanges(Automerge.getChanges(baseline, document), baselineId); }
    finally { Automerge.free(baseline); }
  } finally { Automerge.free(document); }
}
function extendHistoryUsage(current: ActiveHistoryUsage, heads: string[], bytes: Uint8Array): ActiveHistoryUsage {
  const document = Automerge.load<WorkspaceDocumentV2>(bytes);
  try { return receivedHistoryUsage(current, Automerge.getChangesSince(document, heads)); }
  finally { Automerge.free(document); }
}
type OpaqueChatBatch = { version: 1 | 2; capabilities?: string[]; upgradeRequired?: boolean; messages: unknown[]; profiles: unknown[]; typing: unknown[] };
type PendingUpload = { hash: string; object: BlindObject; requestId?: string; observedSequence?: number; bytes?: number; revision?: string; identity?: string };
type ReplicaMetadata = Omit<ReplicaState<BlindObject>, "cursor" | "lastUploaded" | "pending"> & { contentRevision: string };
type SerializedReplica = {
  admissionCache?: ReplicaAdmissionCache;
  version: 1 | 2 | 3 | 4 | 5 | 6;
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
  pending?: PendingUpload;
  replication?: ReplicaMetadata;
  workspaceMirror?: true;
  applied: Record<string, AppliedEvent>;
  publicDelivery?: { pending: boolean; sourceHeads: string[]; error?: string };
};
type WireSnapshot = WorkspaceReplicaSnapshot<IncomingAuthorizationBundle, OpaqueChatBatch | null> & { history?: WorkspaceHistorySnapshot };
type WorkspaceProjection = { workspaceId: string; document: string; authorization: IncomingAuthorizationBundle;
  chat: OpaqueChatBatch | null; attachments?: AttachmentLocator[]; history?: OwnerHistorySnapshot };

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
  private historyBasis?: WasmVerifiedReceivedHistoryBaseline;
  private historyUsage: ActiveHistoryUsage = { baselineId: null, admittedChanges: 0, encodedBytes: 0 };
  private scopeAuthoritySnapshot?: unknown;
  private rawDocument: string;
  private authorizations: WorkspaceChangeAuthorization[];
  private chat: OpaqueChatBatch | null;
  private attachments: AttachmentLocator[];
  private contentRevision: string;
  private progress: ReplicaState<BlindObject>;
  private applied: Record<string, AppliedEvent>;
  private definition?: SignedEnvelope<AutomationDefinition>;
  private tombstoned: boolean;
  private running: Promise<unknown> = Promise.resolve();
  private deviceAccessCache = new Map<string, { raw: string; authority: WorkspaceWriteAuthorityEvidence;
    grant: AutomationExecutionGrant | undefined; credential?: RustyAutomationCredential; checkedAt: number; role: ReturnType<typeof WasmStateCore.decideWorkspaceAccess> }>();
  private admissionCache?: { rawDocument: string; authorizations: WorkspaceChangeAuthorization[];
    authority: WorkspaceWriteAuthorityEvidence; result: WorkspaceAdmissionResult;
    control?: { state: AutomationDesiredState; heads: string[] } };
  private sealedAdmission?: ReplicaAdmissionCache;
  private serviceClient?: Promise<ReturnType<typeof createRustyAutomationCredentials>>;
  private serviceCredential?: RustyAutomationCredential;
  private mesh?: AutomationMeshConnection;
  private workspaceCheckpoint?: SerializedReplica["workspaceCheckpoint"];
  private retainedStorage = false;
  private workspaceMirror = false;
  private capturedDeltaBase?: WorkspaceDeltaBase;
  private uploadedDeltaBase?: WorkspaceDeltaBase;
  private engine: ReplicaEngine<Uint8Array, BlindObject, BlindReceipt>;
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
    this.workspaceMirror = serialized?.workspaceMirror === true || Boolean(this.workspaceCheckpoint);
    this.retainedStorage = serialized?.retainedStorage === true;
    this.grant = structuredClone(grant);
    this.bindings = structuredClone(bindings);
    this.authority = structuredClone(authority);
    this.profile = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    this.rawDocument = serialized?.rawDocument ?? "";
    this.history = structuredClone(serialized?.history);
    const baselineId = this.history?.wire ? historyBaselineId(this.history.wire) : null;
    this.historyUsage = parseActiveHistoryUsage(serialized?.historyUsage, baselineId) ?? {
      baselineId, admittedChanges: activeHistoryChangeLimit, encodedBytes: activeHistoryByteLimit,
    };
    this.scopeAuthoritySnapshot = structuredClone(serialized?.scopeAuthoritySnapshot);
    this.authorizations = structuredClone(serialized?.authorizations ?? []);
    this.chat = structuredClone(serialized ? parseOpaqueChat(serialized.chat) : initialChat);
    this.attachments = parseAttachmentLocators(serialized?.attachments);
    this.contentRevision = serialized?.replication?.contentRevision ?? serialized?.contentRevision ?? crypto.randomUUID();
    if (!/^[0-9a-f-]{36}$/i.test(this.contentRevision)) throw new Error("Invalid replica content revision");
    const binding = this.storageBinding();
    const { cursor = 0, lastUploaded = "" } = blind ?? {};
    this.progress = parseReplicaState({ ...emptyReplicaState<BlindObject>(binding, cursor, lastUploaded),
      ...serialized?.replication, cursor, lastUploaded }, binding);
    this.pending = serialized?.pending;
    this.engine = this.createEngine();
    this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, serialized?.applied ?? {});
    this.definition = serialized?.definition;
    this.tombstoned = serialized?.tombstoned === true;
    this.publicDelivery = structuredClone(serialized?.publicDelivery);
    this.sealedAdmission = serialized?.admissionCache;
  }

  static async activate(packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin?: string): Promise<AutomationReplica> {
    return AutomationReplica.activatePacket(packet, profile, expectedOrigin,
      source => importWorkspaceHistory(source, WasmStateCore as never));
  }

  private static async activatePacket(packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin: string | undefined,
    admit: (source: WorkspaceAdmissionSource) => WorkspaceAdmissionResult, retained?: { authority: WorkspaceWriteAuthorityEvidence; heads: string[];
      usage?: ActiveHistoryUsage; history?: StoredWorkerHistoryBasis; storage?: boolean; checkpoint?: SerializedReplica["workspaceCheckpoint"] }): Promise<AutomationReplica> {
    await initializeAutomerge();
    if (!packet.persist) throw new Error("Automation activation requires durable replica persistence");
    const sourceBytes = decodeBlindBytes(packet.initial.document);
    if (sourceBytes.length > maximumSnapshotBytes) throw new Error("Initial workspace snapshot exceeds the size limit");
    const authorityFromAdmission = await validateActivation(packet, profile);
    const replica = new AutomationReplica(profile, packet.workspaceId, packet.blind, packet.grant,
      packet.bindings, authorityFromAdmission,
      packet.persist, packet.transport, undefined, parseOpaqueChat(packet.initial.chat));
    replica.mesh = packet.mesh ? parseAutomationMeshConnection(packet.mesh) : undefined;
    replica.workspaceCheckpoint = retained?.checkpoint;
    replica.workspaceMirror = packet.workspaceMirror === true || Boolean(retained?.checkpoint);
    replica.retainedStorage = retained?.storage === true;
    if (!isMembershipGrant(packet.grant)) await replica.confirmStorageAccess();
    if (packet.initial.scopeAuthoritySnapshot) replica.scopeAuthoritySnapshot = validateWorkerHistoryAuthority(packet.initial.scopeAuthoritySnapshot,
      packet.workspaceId, authorityFromAdmission.currentOwner);
    try {
      if (packet.initial.history) {
        if (!replica.scopeAuthoritySnapshot) throw new Error("Worker history requires an admitted signed scope authority");
        const ensureCurrent = () => replica.assertActive();
        if (retained?.history) {
          replica.history = structuredClone(retained.history);
          replica.historyBasis = await restoreWorkerHistoryBasis(replica.history, packet.workspaceId,
            replica.scopeAuthoritySnapshot, ensureCurrent, ensureCurrent, replica.storageConfig);
        } else {
          const legacy = "basis" in packet.initial.history;
          const received = await receiveWorkerHistoryBasis({ wire: packet.initial.history, workspaceId: packet.workspaceId,
            trustedScopeAuthority: replica.scopeAuthoritySnapshot, guard: ensureCurrent, ensureCurrent,
            ...(legacy ? { config: replica.blind, fetch: replica.historyArchiveFetch(ensureCurrent) } : {}) });
          replica.history = received.stored; replica.historyBasis = received.basis;
        }
      }
      const source = { workspaceId: packet.workspaceId, remote: sourceBytes, authorization: packet.initial.authorization,
        knownAuthority: retained?.authority ?? null, receivedBasis: replica.historyBasis, now: Date.now() };
      const admission = admit(source);
      assertFullyAdmitted(admission, sourceBytes);
      replica.rawDocument = encodeBlindBytes(sourceBytes);
      replica.definition = packet.definition;
      replica.authorizations = mergeAuthorizationRecords([], admission.verifiedAuthorizations);
      replica.admissionCache = { rawDocument: replica.rawDocument, authorizations: replica.authorizations, authority: replica.authority, result: admission };
      replica.attachments = mergeAttachmentLocators(packet.initial.attachments);
      replica.historyUsage = retained?.usage
        ? extendHistoryUsage(retained.usage, retained.heads, sourceBytes)
        : measureInitialHistoryUsage(sourceBytes, replica.historyBasis?.document(),
          replica.history ? historyBaselineId(replica.history.wire) : null);
      const control = replica.controlForRuntime();
      replica.tombstoned = control.state === "deleted";
      replica.mergeWorkspaceApproval(admission);
      await replica.confirmAccess();
      if (expectedOrigin) replica.observationForRuntime(expectedOrigin, crypto.randomUUID());
      await replica.persistState();
      return replica;
    } catch (error) { replica.historyBasis?.free(); throw error; }
  }

  static async renew(serialized: string, packet: ReplicaActivationPacket, profile: LocalProfile, expectedOrigin: string): Promise<AutomationReplica> {
    return AutomationReplica.renewExisting(serialized, packet, profile, expectedOrigin, false);
  }

  /** Explicit owner adoption attaches a typed contract to the same durable legacy executor. */
  static async adoptLegacy(serialized: string, packet: AutomationActivationPacket, profile: LocalProfile, expectedOrigin: string): Promise<AutomationReplica> {
    return AutomationReplica.renewExisting(serialized, packet, profile, expectedOrigin, true);
  }

  private static async renewExisting(serialized: string, packet: ReplicaActivationPacket, profile: LocalProfile,
    expectedOrigin: string, adoptLegacy: boolean): Promise<AutomationReplica> {
    await initializeAutomerge();
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
    const prior = JSON.parse(serialized) as SerializedReplica;
    const admission = await validateSerialized(prior, profile, "renewal");
    return AutomationReplica.renewAdmitted(prior, packet, profile, expectedOrigin, adoptLegacy, admission, admission.retainedUsage);
  }

  private static async renewAdmitted(prior: SerializedReplica, packet: ReplicaActivationPacket, profile: LocalProfile,
    expectedOrigin: string, adoptLegacy: boolean, admission: WorkspaceAdmissionResult,
    retainedUsage?: ActiveHistoryUsage): Promise<AutomationReplica> {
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
    const retainedStorage = Boolean(meshUpgrade && (history || prior.pending || prior.workspaceCheckpoint?.configuration) && !packet.blind && prior.blind);
    const blind = retainedStorage && prior.blind
      ? { ...prior.blind, readToken: "", writeToken: "" } : packet.blind;
    if (!meshUpgrade && prior.blind?.origin !== blind?.origin) throw new Error(`Automation renewal storage origin mismatch: expected ${prior.blind?.origin}, received ${blind?.origin}`);
    const rotatedStorage = prior.blind?.contentKey !== blind?.contentKey ||
      prior.blind?.scopeId !== blind?.scopeId || prior.blind?.keyEpoch !== blind?.keyEpoch;
    const combined = mergeDocuments(decodeBlindBytes(prior.rawDocument), decodeBlindBytes(packet.initial.document), actorIdForProfile(profile));
    if (prior.pending && rotatedStorage && !meshUpgrade) throw new Error("Drain the exact pending upload before renewing approval with different storage credentials");
    let publish = false;
    const replica = await AutomationReplica.activatePacket({ ...packet,
      workspaceMirror: prior.pending ? undefined : packet.workspaceMirror ?? prior.workspaceMirror,
      ...(blind ? { blind } : {}), persist: async value => {
      if (publish) await packet.persist!(value);
    }, initial: { ...packet.initial, ...(history ? { history,
      scopeAuthoritySnapshot: prior.scopeAuthoritySnapshot ?? packet.initial.scopeAuthoritySnapshot } : {}),
      document: encodeBlindBytes(combined),
      authorization: normalizeBundle(packet.initial.authorization, prior.authorizations),
      chat: mergeOpaqueChat(prior.chat, packet.initial.chat),
      attachments: mergeAttachmentLocators(prior.attachments, packet.initial.attachments),
    } }, profile, expectedOrigin, source => computeWorkspaceAdmission({ ...source,
      history: { kind: "admitted", base: {
        document: admission.authorizedDocument, heads: admission.authorizedHeads, decisions: admission.decisions, records: prior.authorizations,
        authorityIdentity: admissionAuthorityIdentity(prior.authority),
      } } }, WasmStateCore as never), { authority: prior.authority, heads: admission.authorizedHeads,
        usage: retainedUsage, history: prior.history, storage: retainedStorage, checkpoint: prior.workspaceCheckpoint });
    if (replica.controlForRuntime().state === "deleted") throw new Error("Deleted automation cannot be renewed");
    replica.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, prior.applied);
    replica.pending = blind ? prior.pending : undefined;
    replica.cursor = (rotatedStorage ? blind?.cursor : prior.blind?.cursor) ?? 0;
    replica.lastUploaded = rotatedStorage ? "" : prior.blind?.lastUploaded ?? "";
    publish = true;
    await replica.persistState();
    return replica;
  }

  static async restore(serialized: string, profile: LocalProfile,
    persist?: (serialized: string) => Promise<void>, transport: ReplicaTransport = defaultTransport): Promise<AutomationReplica> {
    await initializeAutomerge();
    if (!persist) throw new Error("Automation restore requires durable replica persistence");
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
    const value = JSON.parse(serialized) as SerializedReplica;
    const storedAuthority = value.authority;
    const admission = await validateSerialized(value, profile, "restore");
    const basis = await restoreSerializedHistory(value, () => assertLegacyGrantCurrent(value.grant));
    const replica = new AutomationReplica(profile, value.workspaceId, value.blind, value.grant,
      value.bindings, value.authority,
      persist, transport, value);
    replica.historyBasis = basis;
    if (value.authority !== storedAuthority) replica.contentRevision = crypto.randomUUID();
    replica.rememberAdmission(admission);
    if (replica.mesh) replica.assertActive();
    else await replica.confirmStorageAccess();
    assertFullyAdmitted(await replica.revalidate(), decodeBlindBytes(replica.rawDocument));
    // Legacy fallback counters are not evidence of actual active history size.
    if (!admission.retainedUsage) {
      replica.historyUsage = measureInitialHistoryUsage(decodeBlindBytes(replica.rawDocument), basis?.document(),
        replica.history ? historyBaselineId(replica.history.wire) : null);
    }
    replica.controlForRuntime();
    if (!replica.mesh && !replica.workspaceMirror) await replica.validateStoredProgress();
    if (value.authority !== storedAuthority) await replica.persistState();
    else if (value.admissionCache?.payload.version === 1) {
      await replica.refreshAdmissionCheckpoint();
      if (replica.sealedAdmission) await persist(replica.serialize());
    }
    return replica;
  }

  /** Historical contracts permit owner inspection only. Never expose an expired writer to callers. */
  static async inspectForManagement(serialized: string, profile: LocalProfile,
    persist: (serialized: string) => Promise<void>, transport: ReplicaTransport = defaultTransport): Promise<AutomationManagementInspector> {
    const value = await parseManagementReplica(serialized, persist);
    const admission = await validateSerialized(value, profile, "management");
    const basis = await restoreSerializedHistory(value, () => {});
    const replica = AutomationReplica.openManagedReplica(value, profile, persist, transport, admission, basis);
    if (value.admissionCache?.payload.version === 1) await replica.persistState();
    return replica.managementInspector();
  }

  /** Rebuild only an unavailable local checkpoint, after a signed request by the current owner. */
  static async recoverAutomationAdmissionCheckpoint(serialized: string, profile: LocalProfile,
    persist: (serialized: string) => Promise<void>, guard: (inspector: AutomationManagementInspector) => Promise<void>,
    requester: { workspaceId: string; personId: string }, transport: ReplicaTransport = defaultTransport): Promise<string> {
    const value = await parseManagementReplica(serialized, persist);
    if (value.workspaceId !== requester.workspaceId || value.authority?.currentOwner?.personId !== requester.personId) {
      throw new Error("Only the current workspace owner can recover automation admission");
    }
    const basis = await restoreSerializedHistory(value, () => {});
    try {
      const admission = await validateSerialized(value, profile, "management", (epoch) =>
        admitHistoricalAutomationAuthority({ workspaceId: value.workspaceId, epoch, bytes: decodeBlindBytes(value.rawDocument),
          authorization: { version: 1, records: value.authorizations, authority: value.authority }, receivedBasis: basis }).admission);
      const replica = AutomationReplica.openManagedReplica(value, profile, persist, transport, admission, basis);
      assertFullyAdmitted(admission, decodeBlindBytes(value.rawDocument));
      await guard(replica.managementInspector());
      await replica.persistState();
      return replica.serialize();
    } finally { basis?.free(); }
  }

  private static openManagedReplica(value: SerializedReplica, profile: LocalProfile, persist: (value: string) => Promise<void>,
    transport: ReplicaTransport, admission: StoredReplicaAdmission, basis?: WasmVerifiedReceivedHistoryBaseline): AutomationReplica {
    const replica = new AutomationReplica(profile, value.workspaceId, value.blind, value.grant,
      value.bindings, value.authority, persist, transport, value);
    replica.historyBasis = basis;
    replica.rememberAdmission(admission);
    if (!admission.retainedUsage) {
      replica.historyUsage = measureInitialHistoryUsage(decodeBlindBytes(replica.rawDocument), basis?.document(),
        replica.history ? historyBaselineId(replica.history.wire) : null);
    }
    return replica;
  }

  /** Restrict an already admitted instance to guarded management, sharing its durable progress and admission. */
  managementInspector(): AutomationManagementInspector {
    const replica = this;
    return Object.freeze({
      pull: (guard: () => Promise<void>) => replica.enqueue(async () => {
        if (replica.mesh) { await guard(); await replica.syncMesh(false); await guard(); return; }
        if (replica.workspaceMirror) { await replica.syncWorkspaceMirror(false, guard); return; }
        const engine = replica.createEngine(async () => {
          await guard();
          assertFullyAdmitted(replica.admission(), decodeBlindBytes(replica.rawDocument));
        });
        if (!await engine.pull()) throw new Error("Automation management is still catching up; retry inspection");
      }),
      renew: (packet: ReplicaActivationPacket, origin: string, adoptLegacy: boolean) => replica.enqueue(() =>
        AutomationReplica.renewAdmitted(JSON.parse(replica.serialize()) as SerializedReplica, packet, replica.profile, origin, adoptLegacy,
          replica.admission(), replica.historyUsage)),
      drainPending: (guard: () => Promise<void>) => replica.enqueue(async () => {
        if (replica.workspaceMirror && !replica.pending) { await replica.syncWorkspaceMirror(true, guard); return; }
        const engine = replica.createEngine(async () => {
          await guard();
          assertFullyAdmitted(replica.admission(), decodeBlindBytes(replica.rawDocument));
        });
        await engine.drainPending();
      }),
      rotateStorageCredentials: (nextBlind: BlindReplicaConfig, persist: (serialized: string) => Promise<void>,
        guard: () => void | Promise<void>) => AutomationReplica.rotateStorageCredentials(
        replica.serialize(), replica.profile, nextBlind, persist, guard, replica.transport),
      prepareHistory: (snapshot: unknown, guard: () => Promise<void>) => replica.enqueue(async () => {
        await guard();
        const anchor = validateWorkerHistoryAuthority(snapshot, replica.workspaceId, replica.authority.currentOwner);
        const previous = replica.scopeAuthoritySnapshot;
        // Preserve the original admitted anchor so older signed baselines still reverify after control advances.
        if (previous && canonicalizeJson((previous as { genesis?: unknown }).genesis) !==
          canonicalizeJson((anchor as { genesis?: unknown }).genesis)) throw new Error("History preparation cannot replace the admitted scope root");
        replica.scopeAuthoritySnapshot = previous ?? anchor;
        try { await guard(); await replica.persistState(); }
        catch (error) { replica.scopeAuthoritySnapshot = previous; throw error; }
        if (replica.workspaceMirror && !replica.pending) await replica.syncWorkspaceMirror(true, guard, true);
        else {
          const engine = replica.createEngine(async () => { await guard(); assertFullyAdmitted(replica.admission(), decodeBlindBytes(replica.rawDocument)); });
          await engine.drainPending();
          await engine.push();
          await guard();
          if (replica.progress.pending) throw new Error("Worker history preparation still has an unconfirmed original snapshot");
        }
        await guard();
        const document = Automerge.load<WorkspaceDocumentV2>(decodeBlindBytes(replica.rawDocument));
        try {
          const heads = Automerge.getHeads(document).sort();
          if (heads.length > 256) throw new Error("Worker history frontier exceeds transition bound");
          return heads;
        } finally { Automerge.free(document); }
      }),
      verifyHistory: (baselineId: string, sourceHeads: string[], guard: () => Promise<void>) => replica.enqueue(async () => {
        await guard();
        const checkpoint = replica.workspaceCheckpoint;
        if (checkpoint?.configuration) {
          const result = JSON.parse(evaluateWorkspace(checkpoint.configuration, "null", checkpoint.bytes,
            JSON.stringify({ type: "verifyArchivedFrontier", baseline: baselineId, heads: sourceHeads }), Date.now())) as
              { rejection?: string | null };
          if (result.rejection) throw new Error(result.rejection);
          await guard();
          return;
        }
        if (!replica.historyBasis || replica.historyBasis.envelope().payload.baselineId !== baselineId) throw new Error("Worker has not received the exact requested verified history baseline");
        assertFullyAdmitted(replica.admission(), decodeBlindBytes(replica.rawDocument));
        await assertWorkerHistoryCoversHeads(replica.historyBasis, sourceHeads, guard);
        await guard();
      }),
      historyBaselineId: () => replica.historyBasis?.envelope().payload.baselineId,
      assertOwner: (identity: WorkspaceWriteAuthorityEvidence["currentOwner"], deviceId: string) =>
        replica.assertOwnerDeviceForRuntime(identity, deviceId),
      describe: (origin: string, workspaceId: string, definitionId: string) =>
        replica.managementDescription(origin, workspaceId, definitionId),
      serialize: () => replica.serialize(),
    });
  }

  /** Apply a separately authorized Rusty policy revision without renewing the automation grant or running replication. */
  static async refreshStoragePolicy(serialized: string, profile: LocalProfile, policyRevision: number,
    persist: (serialized: string) => Promise<void>, ensureCurrent: () => void | Promise<void>): Promise<AutomationManagementInspector> {
    const profileSnapshot = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    const checkCurrent = ensureCurrent;
    await checkCurrent();
    if (!persist) throw new Error("Automation storage policy refresh requires durable persistence");
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");

    // Management validation admits historical grants without making them executable.
    await AutomationReplica.inspectForManagement(serialized, profileSnapshot, async () => {});
    await checkCurrent();
    const prior = JSON.parse(serialized) as SerializedReplica;
    if (!prior.blind) throw new Error("This participant has no encrypted storage connection");
    if (!Number.isSafeInteger(policyRevision) || policyRevision < 1 || policyRevision < prior.blind.policyRevision) {
      throw new Error("Rusty storage policy revision is stale or invalid");
    }

    let nextSerialized = serialized;
    if (prior.blind.policyRevision !== policyRevision) {
      const next = { ...structuredClone(prior), blind: structuredClone(prior.blind) };
      next.blind.policyRevision = policyRevision;
      if (next.replication) next.replication.binding = automationStorageBinding(next.workspaceId, next.blind);
      nextSerialized = JSON.stringify(next);
      await AutomationReplica.inspectForManagement(nextSerialized, profileSnapshot, async () => {});
      await checkCurrent();
      await persist(nextSerialized);
      await checkCurrent();
    }

    const inspector = await AutomationReplica.inspectForManagement(nextSerialized, profileSnapshot, async () => {});
    await checkCurrent();
    return inspector;
  }

  /** Replace frozen Rusty storage credentials without changing grant, content, or executor provenance. */
  static async rotateStorageCredentials(serialized: string, profile: LocalProfile, nextBlind: BlindReplicaConfig,
    persist: (serialized: string) => Promise<void>, ensureCurrent: () => void | Promise<void>,
    transport: ReplicaTransport = defaultTransport): Promise<AutomationManagementInspector> {
    const targetSnapshot = structuredClone(nextBlind);
    const profileSnapshot = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
      certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } };
    const checkCurrent = ensureCurrent;
    await checkCurrent();
    if (!persist) throw new Error("Automation credential rotation requires durable persistence");
    if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");

    // Management mode validates retained authority, including expired, paused, or deleted executors.
    await AutomationReplica.inspectForManagement(serialized, profileSnapshot, async () => {}, transport);
    await checkCurrent();
    const prior = JSON.parse(serialized) as SerializedReplica;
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
      const inspector = await AutomationReplica.inspectForManagement(serialized, profileSnapshot, async () => {}, transport);
      await checkCurrent();
      return inspector;
    }
    if (!Number.isSafeInteger(prior.blind.policyRevision) || prior.blind.policyRevision < 1 ||
      !Number.isSafeInteger(target.policyRevision) || target.policyRevision <= prior.blind.policyRevision ||
      prior.blind.keyEpoch >= Number.MAX_SAFE_INTEGER || target.keyEpoch <= prior.blind.keyEpoch ||
      target.readToken === prior.blind.readToken || target.writeToken === prior.blind.writeToken) {
      throw new Error("Rusty credential rotation must advance policy and the content-key epoch while retaining every old key");
    }
    assertRetainsReplicaContentKeys(prior.blind, target);
    if (prior.pending) throw new Error("Drain the exact pending Worker upload before rotating storage credentials");
    if (prior.workspaceCheckpoint?.configuration) {
      const { mirror } = JSON.parse(evaluateWorkspace(prior.workspaceCheckpoint.configuration, "null",
        prior.workspaceCheckpoint.bytes, '{"type":"inspect"}', Date.now())) as { mirror?: { hasPendingWrites: boolean } };
      if (mirror?.hasPendingWrites) {
        throw new Error("Drain the workspace journal before rotating storage credentials");
      }
    }

    const next = structuredClone(prior);
    // Keep the current Worker-state reader and its active-history accounting
    // across credential rotation. Older versions restore conservatively at the
    // archive threshold, which is safe but would force needless maintenance.
    next.version = 6;
    const activeBaselineId = next.history ? historyBaselineId(next.history.wire) : null;
    next.historyUsage = parseActiveHistoryUsage(next.historyUsage, activeBaselineId) ?? {
      baselineId: activeBaselineId, admittedChanges: activeHistoryChangeLimit, encodedBytes: activeHistoryByteLimit,
    };
    const { purpose: _purpose, preferenceRevision: _preferenceRevision, ...targetCredentials } = target;
    next.blind = { ...targetCredentials, cursor: prior.blind.cursor, lastUploaded: "" };
    const nextBinding = automationStorageBinding(next.workspaceId, next.blind);
    const replication: ReplicaMetadata = structuredClone(prior.replication ?? { version: 1,
      binding: automationStorageBinding(prior.workspaceId, prior.blind), generation: 0,
      contentRevision: prior.contentRevision ?? crypto.randomUUID() });
    if (replication.generation >= Number.MAX_SAFE_INTEGER) throw new Error("Worker replica generation is exhausted");
    replication.binding = nextBinding;
    replication.generation++;
    delete replication.uploadedRevision;
    next.replication = replication;
    const nextSerialized = JSON.stringify(next);

    await AutomationReplica.inspectForManagement(nextSerialized, profileSnapshot, async () => {}, transport);
    await checkCurrent();
    await persist(nextSerialized);
    await checkCurrent();
    const inspector = await AutomationReplica.inspectForManagement(nextSerialized, profileSnapshot, async () => {}, transport);
    await checkCurrent();
    return inspector;
  }

  private managementDescription(origin: string, workspaceId: string, definitionId: string) {
    if (workspaceId !== this.workspaceId || this.definition && this.definition.payload.id !== definitionId) {
      throw new Error("Automation definition does not match this existing workspace instance");
    }
    assertFullyAdmitted(this.admission(), decodeBlindBytes(this.rawDocument));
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

  sync(options?: { publishAfterPending: boolean }): Promise<void> {
    return this.enqueue(async () => {
      await withAutomationSpan(automationTelemetry(), "automation.replication.sync", {
        "workspace.id": this.workspaceId,
        "board.id": this.bindings.boardId,
        "operation.scope": "local-admission,serialization,transport,decrypt-merge,confirmation",
      }, async span => {
        if (this.mesh && await this.tryMesh(true)) return;
        if (this.workspaceMirror && !this.pending) await this.syncWorkspaceMirror(true);
        else {
          await this.confirmStorageAccess();
          this.assertPersistence();
          if (this.pending) {
            try { await this.engine.drainPending(); }
            catch (error) { await this.refreshRejectedCheckpointUpload(error, this.engine, phase => span?.setAttribute("replication.phase", phase)); }
            if (!options?.publishAfterPending) {
              await this.deliverPublicChanges(automationDiagnosticContext(span));
              return;
            }
          }
          await this.engine.pull();
        }
        if (!this.tombstoned && this.controlForRuntime().state === "deleted") {
          this.tombstoned = true;
          await this.persistState();
        }
        if (!this.workspaceMirror) {
          try { await this.engine.push(); }
          catch (error) { await this.refreshRejectedCheckpointUpload(error, this.engine, phase => span?.setAttribute("replication.phase", phase)); }
        }
        span?.setAttribute("replication.phase", "confirm-public-delivery");
        await this.deliverPublicChanges(automationDiagnosticContext(span));
      });
    });
  }

  private async refreshRejectedCheckpointUpload(error: unknown, engine: ReplicaEngine<Uint8Array, BlindObject, BlindReceipt>,
    setPhase: (phase: string) => void): Promise<void> {
    if (!isCheckpointGenerationRequired(error)) throw error;
    const rejected = this.progress.pending && structuredClone(this.progress.pending);
    if (!rejected) throw new Error("Rusty rejected an upload without a durable Worker outbox", { cause: error });

    // Keep exact bytes and request ID durable until the checkpoint snapshot is fully admitted.
    setPhase("refresh-checkpoint-generation");
    const caughtUp = await engine.pull();
    const current = this.progress.pending;
    if (!current || canonicalizeJson(current) !== canonicalizeJson(rejected)) {
      throw new Error("Worker outbox changed while admitting its checkpoint", { cause: error });
    }
    if (!caughtUp || this.progress.cursor <= (rejected.observedSequence ?? 0)) {
      throw new Error("Rusty checkpoint inventory is not fully admitted; retry synchronization", { cause: error });
    }

    const previous = this.progress;
    if (previous.generation >= Number.MAX_SAFE_INTEGER) throw new Error("Worker replica generation is exhausted");
    const refreshed = structuredClone(previous);
    delete refreshed.pending;
    refreshed.generation += 1;
    this.progress = refreshed;
    try { await this.persistState(); }
    catch (persistError) { this.progress = previous; throw persistError; }

    // Rusty rejected the prior object before storage. Replace it only after admitting the newer frontier.
    setPhase("retry-after-checkpoint-generation");
    await engine.push();
  }

  createLead(eventId: string, normalized: NormalizedLead, decision: unknown, columnId = this.bindings.columns.lead): Promise<{ cardId: string; duplicate: boolean }> {
    normalized = structuredClone(normalized);
    decision = structuredClone(decision);
    return this.enqueue(async () => {
      await this.confirmAccess();
      this.assertPersistence();
      await this.revalidate();
      this.assertExecuting();
      if (columnId !== this.bindings.columns.lead && columnId !== this.bindings.columns.applied) throw new Error("Initial application column is not approved");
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
        const values = this.leadValues(normalized);
        const card = { id: cardId,
          parentId: columnId, title: `${requiredText(normalized.company, "company")} — ${requiredText(normalized.role, "role")}`,
          body: normalized.message?.slice(0, 8_000) ?? "", values };
        if (this.grant.payload.automation!.version === 2 && !normalized.source) throw new Error("Source capture context is required for intake v2");
        const command = this.grant.payload.automation!.version === 2
          ? { ...card, kind: "createItemWithApplicationSource" as const, data: await captureApplicationSource(this.workspaceId,
            cardId, eventId, normalized.source!.origin, normalized.source!.page, normalized.jobUrl,
            { messageIds: normalized.messageIds }) }
          : { ...card, kind: "createItem" as const };
        const result = await executeOwnedCommand(document, command, this.profile, actorIdForProfile(this.profile), await this.grantHash(),
          (purpose, binding) => this.executionSigningContext(purpose, binding));
        if (!result.ok) throw new Error(`Lead creation rejected: ${result.error.message}`);
        const previousRaw = this.rawDocument;
        const previousAuthorizations = this.authorizations;
        const previousApplied = this.applied;
        const previousHistoryUsage = this.historyUsage;
        const previousRevision = this.contentRevision;
        const previousAdmission = this.admissionCache;
        await this.acceptAuthoredDocument(document, result.value.newDoc, result.value.receipt.changeHash, result.value.receipt.beforeHeads);
        this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
        this.applied[eventId] = { kind: "lead", cardId, changeHash: result.value.receipt.changeHash, ...(normalized.messageIds ? { messageIds: [...normalized.messageIds] } : {}) };
        try { await this.persistState(); }
        catch (error) {
          this.rawDocument = previousRaw;
          this.authorizations = previousAuthorizations;
          this.applied = previousApplied;
          this.historyUsage = previousHistoryUsage;
          this.contentRevision = previousRevision;
          this.admissionCache = previousAdmission;
          throw error;
        }
        return { cardId, duplicate: false };
      } finally { Automerge.free(document); }
    });
  }

  moveCard(eventId: string, cardId: string, columnId: string, expectedWorkflow: ExpectedWorkflow): Promise<{ cardId: string; duplicate: boolean }> {
    return this.enqueue(async () => {
      await this.confirmAccess();
      this.assertPersistence();
      await this.revalidate();
      this.assertExecuting();
      if (columnId !== this.bindings.columns.applied && columnId !== this.bindings.columns.interview && columnId !== this.bindings.columns.rejected) {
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
        const previousAdmission = this.admissionCache;
        await this.acceptAuthoredDocument(document, result.value.newDoc, result.value.receipt.changeHash, result.value.receipt.beforeHeads);
        this.applied = Object.assign(Object.create(null) as Record<string, AppliedEvent>, previousApplied);
        this.applied[eventId] = { kind: "move", cardId, columnId, changeHash: result.value.receipt.changeHash };
        try { await this.persistState(); }
        catch (error) {
          this.rawDocument = previousRaw;
          this.authorizations = previousAuthorizations;
          this.applied = previousApplied;
          this.historyUsage = previousHistoryUsage;
          this.contentRevision = previousRevision;
          this.admissionCache = previousAdmission;
          throw error;
        }
        return { cardId, duplicate: false };
      } finally { Automerge.free(document); }
    });
  }

  appendEmailNote(eventId: string, cardId: string, mail: ForwardedMail): Promise<{ cardId: string; duplicate: boolean } | { review: string }> {
    mail = structuredClone(mail);
    return this.enqueue(async () => {
      await this.confirmAccess();
      this.assertPersistence();
      await this.revalidate();
      this.assertExecuting();
      const fieldId = this.bindings.fieldIds.notes;
      if (!fieldId || !this.grant.payload.automation!.fieldIds.includes(fieldId)) {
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
        const previousAdmission = this.admissionCache;
        await this.acceptAuthoredDocument(document, result.value.newDoc, result.value.receipt.changeHash, result.value.receipt.beforeHeads);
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
          this.admissionCache = previousAdmission;
          throw error;
        }
        return { cardId, duplicate };
      } finally { Automerge.free(document); }
    });
  }

  candidates(includeArchived = false): AutomationCandidate[] {
    this.assertActive();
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
        .map(item => ({ cardId: item.id, title: item.title, company: stringValue(item.values[this.bindings.fieldIds.company]),
          role: stringValue(item.values[this.bindings.fieldIds.role]),
          ...(this.bindings.fieldIds.jobUrl && stringValue(item.values[this.bindings.fieldIds.jobUrl])
            ? { jobUrl: stringValue(item.values[this.bindings.fieldIds.jobUrl]) } : {}),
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
    const currentLeads = this.candidates().filter(card => card.columnId === this.bindings.columns.lead);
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
      await this.confirmAccess(); this.assertPersistence();
      await this.revalidate(); this.assertExecuting();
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

  bindingsForRuntime(): AutomationGrantScope["columns"] { return { ...this.bindings.columns }; }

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
    let control = this.cachedAdmission()?.control;
    if (!control) {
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
        control = automationLifecycle(entity);
        this.admissionCache!.control = control;
      } finally { Automerge.free(document); }
    }
    return { state: this.tombstoned ? "deleted" : control.state, heads: [...control.heads] };
  }

  observationForRuntime(origin: string, nonce: string) {
    const definition = this.definitionForRuntime();
    if (!definition) throw new Error("Legacy automation has no confirmed control contract");
    const document = this.admittedDocument();
    try {
      const entity = document.entities[automationEntityId(definition.id)];
      if (!hasEntityKind(entity, "automation") || entity.executor.origin !== origin) throw new Error("Automation executor origin differs from this Worker");
    } finally { Automerge.free(document); }
    return { kind: "automation-observation" as const, version: 1 as const, origin, integrationId: definition.id,
      workspaceId: this.workspaceId, grantId: this.grant.payload.grantId, nonce, issuedAt: Date.now(), ...this.controlForRuntime() };
  }

  allowsSource(source: "website" | "email"): boolean {
    const sources = this.definitionForRuntime()?.parameters.sources;
    return this.controlForRuntime().state === "active" && (sources === undefined || Array.isArray(sources) && sources.includes(source));
  }

  serialize(): string {
    return JSON.stringify({ version: 6,
      ...(this.sealedAdmission ? { admissionCache: this.sealedAdmission } : {}),
      workspaceId: this.workspaceId,
      ...(this.storageConfig ? { blind: { ...this.blind, cursor: this.cursor, lastUploaded: this.lastUploaded } } : {}),
      ...(this.workspaceMirror ? { workspaceMirror: true as const } : {}),
      ...(this.mesh ? { mesh: this.mesh } : {}),
      ...(this.workspaceCheckpoint ? { workspaceCheckpoint: this.workspaceCheckpoint } : {}),
      ...(this.retainedStorage ? { retainedStorage: true as const } : {}),
      ...(this.history ? { history: this.history } : {}), ...(this.scopeAuthoritySnapshot ? { scopeAuthoritySnapshot: this.scopeAuthoritySnapshot } : {}),
      historyUsage: this.historyUsage,
      grant: this.grant, ...(this.definition ? { definition: this.definition } : {}), bindings: this.bindings, authority: this.authority, rawDocument: this.rawDocument,
      authorizations: this.authorizations, chat: this.chat, ...(this.tombstoned ? { tombstoned: true as const } : {}),
      ...(this.attachments.length ? { attachments: this.attachments } : {}),
      ...(this.publicDelivery ? { publicDelivery: this.publicDelivery } : {}),
      ...(this.pending ? { pending: this.pending } : {}),
      replication: this.replicationMetadata(), applied: this.applied } satisfies SerializedReplica);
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
          if (!this.historyBasis) throw new Error("Synchronize this board before public delivery");
          await assertWorkerHistoryCoversHeads(this.historyBasis, missing, ensureCurrent);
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

  private get cursor(): number { return this.progress.cursor; }
  private set cursor(value: number) { this.progress.cursor = value; }
  private get lastUploaded(): string { return this.progress.lastUploaded; }
  private set lastUploaded(value: string) { this.progress.lastUploaded = value; }
  private get pending(): PendingUpload | undefined { return this.progress.pending; }
  private set pending(value: PendingUpload | undefined) {
    if (!value) { delete this.progress.pending; return; }
    this.progress.pending = { ...value, requestId: value.requestId ?? crypto.randomUUID(),
      bytes: value.bytes ?? decodeBlindBytes(value.object.ciphertext).length - 16 };
  }

  private replicationMetadata(): ReplicaMetadata {
    const { version, binding, generation, uploadedRevision, contentIdentity } = this.progress;
    return { version, binding, generation, ...(uploadedRevision === undefined ? {} : { uploadedRevision }),
      ...(contentIdentity === undefined ? {} : { contentIdentity }), contentRevision: this.contentRevision };
  }

  private storageBinding(): string {
    return this.storageConfig ? automationStorageBinding(this.workspaceId, this.storageConfig) : canonicalizeJson([this.workspaceId, "mesh"]);
  }

  private get blind(): BlindReplicaConfig {
    if (!this.storageConfig) throw new Error("This participant has no encrypted storage connection");
    return this.storageConfig;
  }

  private createEngine(managementGuard?: () => Promise<void>): ReplicaEngine<Uint8Array, BlindObject, BlindReceipt> {
    const fetcher = this.storageFetcher();
    const requestOptions: [RustyFetch] | [] = fetcher ? [fetcher] : [];
    return new ReplicaEngine(this.progress.binding, {
      repository: {
        read: async () => this.progress,
        commit: async (expected, next) => {
          if (this.progress.generation !== expected) throw new Error("Replica progress changed during persistence");
          const previous = this.progress;
          this.progress = structuredClone(next);
          try { await this.persistState(); }
          catch (error) { this.progress = previous; throw error; }
        },
      },
      content: {
        revision: async () => this.contentRevision,
        capture: () => this.captureSnapshot(Boolean(managementGuard)),
        seal: plaintext => encryptBlindObject(this.blind.scopeId, this.blind.keyEpoch, decodeBlindBytes(this.blind.contentKey), plaintext),
      },
      transport: {
        inventory: cursor => this.transport.inventory({ ...this.blind }, cursor, ...requestOptions),
        download: id => this.transport.download({ ...this.blind }, id, ...requestOptions),
        upload: (object, requestId, observedSequence) => this.transport.upload({ ...this.blind }, object, requestId, observedSequence, ...requestOptions),
      },
      admit: object => this.receiveSnapshot(object, managementGuard),
      observe: (_event, detail) => {
        if (detail.phase === "uploaded" || detail.phase === "already-stored") this.uploadedDeltaBase = this.capturedDeltaBase;
      },
      verifyReceipt: async (receipt, object, requestId) => {
        await verifyBlindReceipt(receipt, this.blind, object, requestId);
        // A retry may deliver an older snapshot before publishing newer local commands.
        // Only the exact current captured revision can attest to the current event map.
        const included = this.progress.pending?.revision === this.contentRevision ? this.applied : {};
        await this.transport.receiptVerified?.(receipt, object, requestId, included);
      },
      guard: async () => {
        if (managementGuard) await managementGuard();
        else await this.confirmStorageAccess(false);
        this.assertPersistence();
        if (this.storageBinding() !== this.progress.binding) throw new Error("Rusty credential binding changed during replication");
      },
    });
  }

  private wireSnapshot(): WireSnapshot {
    return { version: 1, workspaceId: this.workspaceId, document: this.rawDocument,
      authorization: { version: 1, records: normalizeWireAuthorizations(this.authorizations), authority: this.authority }, chat: this.chat,
      ...(this.attachments.length ? { attachments: this.attachments } : {}) };
  }

  private async captureSnapshot(management = false) {
    const admission = management ? this.admission() : await this.revalidate();
    if (admission.quarantinedHashes.length || admission.pendingHashes.length) throw new Error("Unadmitted workspace changes prevent replica upload");
    const snapshot = this.wireSnapshot();
    const plaintext = new TextEncoder().encode(canonicalizeJson(snapshot));
    if (plaintext.length > maximumSnapshotBytes) throw new Error("Automation snapshot exceeds the Rusty object limit");
    const { base, delta } = await prepareWorkspaceReplicaDelta(snapshot, this.uploadedDeltaBase);
    const payload = delta && delta.length <= maximumSnapshotBytes ? delta : plaintext;
    this.capturedDeltaBase = base;
    return { hash: await blindHash(plaintext), bytes: payload.length, payload };
  }

  private workspaceProjection(): WorkspaceProjection {
    return { workspaceId: this.workspaceId, document: this.rawDocument,
      authorization: { version: 1, records: normalizeWireAuthorizations(this.authorizations), authority: this.authority }, chat: this.chat,
      ...(this.attachments.length ? { attachments: this.attachments } : {}) };
  }

  private replaceEvidence(rawDocument: string, authorizations: WorkspaceChangeAuthorization[],
    authority: WorkspaceWriteAuthorityEvidence, chat: OpaqueChatBatch | null = this.chat,
    attachments: AttachmentLocator[] = this.attachments): void {
    if (rawDocument === this.rawDocument && authorizations === this.authorizations && authority === this.authority && chat === this.chat &&
      sameAttachmentLocators(attachments, this.attachments)) return;
    const admissionUnchanged = rawDocument === this.rawDocument && authorizations === this.authorizations && authority === this.authority;
    this.rawDocument = rawDocument;
    this.authorizations = authorizations;
    this.authority = authority;
    this.chat = chat;
    this.attachments = parseAttachmentLocators(attachments);
    this.contentRevision = crypto.randomUUID();
    if (!admissionUnchanged) this.admissionCache = undefined;
  }

  private async receiveSnapshot(object: BlindObject, managementGuard?: () => Promise<void>): Promise<{ hash: string }> {
    const plaintext = await openWithReplicaContentKeys(this.blind, object.keyEpoch,
      key => decryptBlindObject(object, this.blind.scopeId, object.keyEpoch, decodeBlindBytes(key)));
    if (plaintext.length > maximumSnapshotBytes) throw new Error("Encrypted automation snapshot exceeds the size limit");
    if (!managementGuard && this.progress.uploadedRevision === this.contentRevision) {
      const hash = await blindHash(plaintext);
      if (hash === this.progress.lastUploaded) {
        // This exact authenticated snapshot is already admitted. The engine still persists its cursor.
        this.uploadedDeltaBase = (await prepareWorkspaceReplicaDelta(this.wireSnapshot())).base;
        return { hash };
      }
    }
    const snapshot = await readWorkspaceReplicaSnapshot<IncomingAuthorizationBundle, OpaqueChatBatch | null>(plaintext,
      this.workspaceId, async () => decodeBlindBytes(this.rawDocument));
    await this.mergeWorkspaceProjection(snapshot, managementGuard);
    return { hash: await blindHash(new TextEncoder().encode(canonicalizeJson(snapshot))) };
  }

  private async mergeWorkspaceProjection(snapshot: Omit<WorkspaceProjection, "history"> & { history?: unknown; historyArchive?: unknown }, managementGuard?: () => Promise<void>): Promise<void> {
    if (snapshot.workspaceId !== this.workspaceId) throw new Error("Replica snapshot belongs to another workspace");
    const revision = this.contentRevision;
    const ensureCurrent = () => {
      if (revision !== this.contentRevision) throw new Error("Worker content changed during history receive");
      if (!managementGuard) this.assertActive();
    };
    const guard = async () => { ensureCurrent(); if (managementGuard) await managementGuard(); ensureCurrent(); };
    const nextChat = mergeOpaqueChat(this.chat, parseOpaqueChat(snapshot.chat));
    const nextAttachments = mergeAttachmentLocators(this.attachments, snapshot.attachments);
    const incoming = decodeBlindBytes(snapshot.document), local = decodeBlindBytes(this.rawDocument);
    let nextHistory = this.history, nextBasis = this.historyBasis, switching = false;
    const history = snapshot.history === undefined ? undefined : parseStorageHistorySnapshot(snapshot.history);
    const referenced = history && "kind" in history;
    const sameHistory = history && (referenced ? history.signedJson === this.history?.wire.signedJson
      : canonicalizeJson(history) === canonicalizeJson(this.history?.wire ?? null));
    if (history && !sameHistory) {
      if (!this.scopeAuthoritySnapshot) throw new Error("Worker history requires an admitted signed scope authority");
      if (this.progress.pending) throw new Error("Confirm the exact original Worker outbox before switching history basis");
      const fetch = "basis" in history || referenced ? this.historyArchiveFetch(guard) : undefined;
      const received = await receiveWorkerHistoryBasis({ wire: history, workspaceId: this.workspaceId,
        trustedScopeAuthority: this.scopeAuthoritySnapshot, previous: this.historyBasis, guard, ensureCurrent, config: this.blind, fetch,
        historyArchive: snapshot.historyArchive });
      try {
        const document = Automerge.load<WorkspaceDocumentV2>(local);
        try {
          const heads = Automerge.getHeads(document);
          if (fetch && "basis" in history) {
            if (!await legacyHistoryReader(history, this.blind).coversHeads(received.basis, heads, fetch)) {
              throw new Error("The board checkpoint does not cover this Worker branch");
            }
          } else await assertWorkerHistoryCoversHeads(received.basis, heads, guard);
        }
        finally { Automerge.free(document); }
      } catch (error) { received.basis.free(); throw error; }
      nextHistory = received.stored; nextBasis = received.basis; switching = true;
    }
    const merged = switching ? incoming : mergeDocuments(local, incoming, actorIdForProfile(this.profile));
    const bundle = switching ? snapshot.authorization : normalizeBundle(snapshot.authorization, this.authorizations);
    const authority = nextBasis ? mergeAuthority(bundle.authority, this.authority) : prepareAuthority(bundle.authority, this.authority, merged, this.workspaceId);
    const retained = this.admissionCache;
    const admittedBase = !switching && retained?.rawDocument === this.rawDocument &&
      retained.authorizations === this.authorizations && retained.authority === this.authority &&
      retained.result.pendingHashes.length === 0 && retained.result.quarantinedHashes.length === 0
      ? { document: local, heads: retained.result.authorizedHeads, decisions: retained.result.decisions, records: this.authorizations,
        authorityIdentity: admissionAuthorityIdentity(this.authority) } : undefined;
    let admission: WorkspaceAdmissionResult;
    try {
      const history = admittedBase ? { kind: "admitted" as const, base: admittedBase }
        : nextBasis ? { kind: "basis" as const, basis: nextBasis } : undefined;
      if (!history) throw new Error("Automation has no verified workspace frontier");
      admission = computeWorkspaceAdmission({ workspaceId: this.workspaceId, remote: merged,
        authorization: { ...bundle, authority }, knownAuthority: this.authority, receivedBasis: nextBasis,
        history, now: Date.now() }, WasmStateCore as never);
      if (switching) assertFullyAdmitted(admission, merged);
    } catch (error) { if (switching) nextBasis?.free(); throw error; }
    let nextHistoryUsage = this.historyUsage;
    const mergedDocument = Automerge.load<WorkspaceDocumentV2>(merged);
    try {
      const previousDocument = Automerge.load<WorkspaceDocumentV2>(local);
      try {
        const admitted = new Set(admission.admittedHashes);
        if (switching && nextBasis) {
          const baselineDocument = Automerge.load<WorkspaceDocumentV2>(nextBasis.document());
          try {
            const tail = Automerge.getChanges(baselineDocument, mergedDocument)
              .filter(change => admitted.has(Automerge.decodeChange(change).hash));
            nextHistoryUsage = receivedHistoryUsage({ baselineId: historyBaselineId(nextHistory!.wire),
              admittedChanges: 0, encodedBytes: 0 }, tail);
          } finally { Automerge.free(baselineDocument); }
        } else {
          const tail = Automerge.getChanges(previousDocument, mergedDocument)
            .filter(change => admitted.has(Automerge.decodeChange(change).hash));
          nextHistoryUsage = receivedHistoryUsage(this.historyUsage, tail);
        }
      } finally { Automerge.free(previousDocument); }
    } catch (error) { if (switching) nextBasis?.free(); throw error; }
    finally { Automerge.free(mergedDocument); }
    const previous = { authority: this.authority, authorizations: this.authorizations, rawDocument: this.rawDocument,
      chat: this.chat, attachments: this.attachments, history: this.history, basis: this.historyBasis, historyUsage: this.historyUsage,
      admission: this.admissionCache };
    const nextAuthorizations = switching ? admission.verifiedAuthorizations
      : mergeAuthorizationRecords(this.authorizations, admission.verifiedAuthorizations);
    if (!switching && retained &&
        canonicalizeJson(admission.authorizedHeads.toSorted()) === canonicalizeJson(retained.result.authorizedHeads.toSorted()) &&
        !admission.pendingHashes.length && !admission.quarantinedHashes.length &&
        canonicalizeJson(nextAuthorizations) === canonicalizeJson(this.authorizations) &&
        canonicalizeJson(authority) === canonicalizeJson(this.authority) &&
        canonicalizeJson(nextChat) === canonicalizeJson(this.chat) && sameAttachmentLocators(nextAttachments, this.attachments)) {
      await guard();
      return;
    }
    this.history = nextHistory; this.historyBasis = nextBasis;
    this.historyUsage = nextHistoryUsage;
    this.replaceEvidence(encodeBlindBytes(merged), nextAuthorizations, authority, nextChat, nextAttachments);
    this.rememberAdmission(admission);
    try { await this.persistState(); }
    catch (error) {
      this.history = previous.history; this.historyBasis = previous.basis;
      this.historyUsage = previous.historyUsage;
      this.replaceEvidence(previous.rawDocument, previous.authorizations, previous.authority, previous.chat, previous.attachments);
      this.contentRevision = revision;
      this.admissionCache = previous.admission;
      if (switching) nextBasis?.free();
      throw error;
    }
    if (switching) previous.basis?.free();
  }

  private async validateStoredProgress(): Promise<void> {
    const snapshot = this.wireSnapshot();
    const plaintext = new TextEncoder().encode(canonicalizeJson(snapshot));
    const hash = await blindHash(plaintext);
    if (this.progress.uploadedRevision === this.contentRevision && this.progress.lastUploaded !== hash) {
      delete this.progress.uploadedRevision;
    }
    const pending = this.progress.pending;
    if (pending && pending.revision === undefined) {
      const previousBytes = await openWithReplicaContentKeys(this.blind, pending.object.keyEpoch,
        key => decryptBlindObject(pending.object, this.blind.scopeId, pending.object.keyEpoch, decodeBlindBytes(key)));
      const previous = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(previousBytes)) as WireSnapshot;
      if (previous.authorization?.version !== 1 || !Array.isArray(previous.authorization.records)) return;
      const normalized = { ...previous, authorization: { ...previous.authorization,
        records: normalizeWireAuthorizations(previous.authorization.records as WorkspaceChangeAuthorization[]) } };
      if (canonicalizeJson(normalized) === canonicalizeJson(snapshot)) {
        this.progress.pending = { ...pending, hash, revision: this.contentRevision };
      }
    }
  }

  private async revalidate() {
    this.assertActive();
    return this.admission();
  }

  private cachedAdmission() {
    const cached = this.admissionCache;
    if (cached?.rawDocument === this.rawDocument && cached.authorizations === this.authorizations && cached.authority === this.authority) return cached;
  }

  private rememberAdmission(result: WorkspaceAdmissionResult): void {
    this.admissionCache = { rawDocument: this.rawDocument, authorizations: this.authorizations, authority: this.authority, result };
  }

  private admission(): WorkspaceAdmissionResult {
    const cached = this.cachedAdmission();
    if (!cached) throw new Error("Automation has no committed workspace admission");
    return cached.result;
  }

  private admittedDocument(): Automerge.Doc<WorkspaceDocumentV2> {
    this.assertActive();
    const bytes = decodeBlindBytes(this.rawDocument);
    const document = Automerge.load<WorkspaceDocumentV2>(bytes, { actor: actorIdForProfile(this.profile) });
    try {
      const admission = this.admission();
      assertFullyAdmitted(admission, bytes);
      return document;
    } catch (error) { Automerge.free(document); throw error; }
  }

  private async acceptAuthoredDocument(previousDocument: Automerge.Doc<WorkspaceDocumentV2>, document: Automerge.Doc<WorkspaceDocumentV2>,
    changeHash: string, beforeHeads: string[]): Promise<void> {
    const newChanges = Automerge.getChangesMetaSince(document, beforeHeads);
    if (newChanges.length !== 1 || newChanges[0]!.hash !== changeHash) {
      throw new Error("Automation authoring produced unexpected Automerge history");
    }
    const authoredBytes = Automerge.getChanges(previousDocument, document);
    if (authoredBytes.length !== 1 || Automerge.decodeChange(authoredBytes[0]!).hash !== changeHash) {
      throw new Error("Automation authoring produced unexpected active history bytes");
    }
    const nextUsage = ensureHistoryBudget(this.historyUsage, authoredBytes);
    const context = await this.executionSigningContext("workspace-changes", { workspaceId: this.workspaceId,
      personId: this.profile.identity.personId, deviceId: this.profile.device.deviceId });
    const evidence = signingEvidence(context);
    const signed = await signWithContext(context, {
      kind: "workspace-changes" as const, version: 1 as const, workspaceId: this.workspaceId,
      hashes: [changeHash], personId: this.profile.identity.personId, deviceId: this.profile.device.deviceId,
    });
    const automationOperation = isStandingGrant(this.grant)
      ? await (await this.credentials()).attest({ kind: "workspace-changes", signature: signed.signature }) : undefined;
    const nextAuthorizations = mergeAuthorizationRecords(this.authorizations, [{ signed,
      ...(automationOperation ? { automationOperation } : {}),
      publicKey: evidence.identity.publicKey, certificates: evidence.certificates, grant: this.grant,
      ownerPublicKey: this.authority.currentOwner.publicKey,
      ownerCertificates: this.authority.currentOwner.certificates }]);
    const candidateRaw = encodeBlindBytes(Automerge.save(document));
    const result = extendAutomationAdmission({ base: previousDocument, document,
      authorization: nextAuthorizations.find(record => record.signed.signature === signed.signature)!,
      authority: this.authority, previous: this.admission() }, WasmTincanbanAdmission);
    if (result.quarantinedHashes.includes(changeHash) || result.pendingHashes.includes(changeHash) || !result.admittedHashes.includes(changeHash)) {
      const decision = result.decisions.find(value => value.hash === changeHash);
      throw new Error(`Rust rejected the scoped automation change: ${JSON.stringify(decision?.status ?? "missing-admission")}`);
    }
    this.replaceEvidence(candidateRaw, nextAuthorizations, this.authority);
    this.historyUsage = nextUsage;
    this.admissionCache = { rawDocument: this.rawDocument, authorizations: this.authorizations, authority: this.authority, result };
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
  private leadValues(normalized: NormalizedLead): Record<string, string> {
    const scope = this.grant.payload.automation!;
    const values: Record<string, string> = {
      [this.bindings.fieldIds.company]: requiredText(normalized.company, "company"),
      [this.bindings.fieldIds.role]: requiredText(normalized.role, "role"),
    };
    if (normalized.jobUrl) values[this.bindings.fieldIds.jobUrl] = normalized.jobUrl.slice(0, 2048);
    if (this.bindings.fieldIds.roleType && normalized.roleType) values[this.bindings.fieldIds.roleType] = normalized.roleType.slice(0, 256);
    if (this.bindings.fieldIds.seniority && normalized.seniority) values[this.bindings.fieldIds.seniority] = normalized.seniority.slice(0, 256);
    if (this.bindings.fieldIds.notes && normalized.message) values[this.bindings.fieldIds.notes] = normalized.source?.origin === "email"
      ? normalized.message : normalized.message.slice(0, 8_000);
    if (this.bindings.fieldIds.sourceText && normalized.sourceText !== undefined) values[this.bindings.fieldIds.sourceText] = normalized.sourceText;
    for (const fieldId of Object.keys(values)) {
      if (!scope.fieldIds.includes(fieldId)) throw new Error("Automation field binding exceeds the signed grant scope");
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

  private historyArchiveFetch(ensureCurrent: () => void | Promise<void>) {
    const fetch = this.storageFetcher() ?? ((url, init) => globalThis.fetch(url, init));
    const { download } = createArchiveRemote(this.blind, { fetch, ensureCurrent });
    return { download, ensureCurrent };
  }

  private async confirmAccess(): Promise<void> {
    if (this.mesh && await this.tryMesh(false)) return;
    if (this.workspaceMirror) await this.syncWorkspaceMirror(false);
    else {
      await this.confirmStorageAccess();
      if (isMembershipGrant(this.grant)) await this.engine.pull();
    }
  }

  private workspaceCheckpointConfiguration() {
    const saved = this.workspaceCheckpoint?.configuration
      ? JSON.parse(this.workspaceCheckpoint.configuration) as { archiveAuthority?: unknown; mirror?: ReturnType<typeof automationMirrorScope> }
      : {};
    return { ...saved, localDevice: this.profile.device.deviceId, localPerson: this.profile.identity.personId,
      localAccessEpoch: this.grant.payload.accessEpoch ?? this.authority.currentEpoch,
      archiveAuthority: this.scopeAuthoritySnapshot ?? saved.archiveAuthority };
  }

  private mergeWorkspaceApproval(admission: WorkspaceAdmissionResult): void {
    const previous = this.workspaceCheckpoint;
    if (!previous) return;
    const config = this.workspaceCheckpointConfiguration();
    const configuration = JSON.stringify(config);
    const now = Date.now();
    const advance = (checkpoint: string, request: unknown) => {
      const result = JSON.parse(evaluateWorkspace(configuration, "null", checkpoint, JSON.stringify(request), now)) as {
        checkpoint: string; rejection?: string | null;
      };
      if (result.rejection) throw new Error(result.rejection);
      return result.checkpoint;
    };
    const current = advance(previous.bytes, { type: "dispatch", event: {
      type: "authority", snapshot: automationWorkspaceAuthority(this.workspaceId, this.authority),
    } });
    // Merge the already admitted approval and local history without requesting new signatures under the old grant.
    const merged = advance(current, { type: "mergeSignedHistory", document: Array.from(admission.authorizedDocument),
      proofs: admission.verifiedAuthorizations });
    const mirror = config.mirror, storage = this.storageConfig;
    // Queue the merged snapshot behind any existing upload, using the existing key until the SDK handles a rotation.
    const bytes = merged !== current && storage?.writeToken && mirror?.scopeId === storage.scopeId && mirror.keyEpoch === storage.keyEpoch
      ? advance(merged, { type: "dispatch", event: { type: "mirrorSnapshot" } }) : merged;
    this.workspaceCheckpoint = { revision: crypto.randomUUID(), configuration, bytes };
  }

  private workspaceCheckpointStore(configuration: string | undefined, ensureCurrent: () => void | Promise<void>): WorkspaceCheckpointStore {
    return {
      read: async () => {
        const previous = this.workspaceCheckpoint;
        return previous && configuration ? { ...previous, configuration } : previous;
      },
      compareAndSet: async (revision, bytes) => {
        await ensureCurrent();
        const previous = this.workspaceCheckpoint;
        if ((previous?.revision ?? 0) !== revision) return false;
        const configured = configuration ?? previous?.configuration;
        if (previous && previous.bytes === bytes && previous.configuration === configured) return true;
        this.workspaceCheckpoint = { revision: crypto.randomUUID(), bytes, configuration: configured };
        try { await this.persistState(); }
        catch (error) { this.workspaceCheckpoint = previous; throw error; }
        return true;
      },
    };
  }

  private async applyWorkspaceProjection(bytes: Uint8Array, proofs: unknown[], authority: WorkspaceWriteAuthorityEvidence,
    managementGuard?: () => Promise<void>, history?: OwnerHistorySnapshot): Promise<void> {
    const records = (proofs as WorkspaceChangeAuthorization[]).map(record => ({
      ...record, grant: record.grant ?? undefined, ownerPublicKey: authority.currentOwner.publicKey,
      ownerCertificates: authority.currentOwner.certificates,
    }));
    const document = encodeBlindBytes(bytes);
    if (!history && authority === this.authority && document === this.rawDocument &&
        canonicalizeJson(normalizeWireAuthorizations(records)) ===
          canonicalizeJson(normalizeWireAuthorizations(this.authorizations))) {
      if (managementGuard) await managementGuard();
      else this.assertActive();
      return;
    }
    await this.mergeWorkspaceProjection({ ...this.workspaceProjection(), document,
      authorization: { version: 1, records, authority }, history }, managementGuard);
  }

  private async syncWorkspaceMirror(deliver: boolean, managementGuard?: () => Promise<void>, publishSnapshot = false): Promise<void> {
    this.assertPersistence();
    if (managementGuard) await managementGuard();
    else await this.confirmStorageAccess();
    const ensureCurrent = managementGuard ?? (() => this.assertActive());
    const mirror = automationMirrorScope(this.blind);
    const config = { ...this.workspaceCheckpointConfiguration(), mirror };
    const configuration = JSON.stringify(config);
    const snapshot = automationWorkspaceAuthority(this.workspaceId, this.authority);
    const previous = this.workspaceCheckpoint?.configuration
      ? JSON.parse(this.workspaceCheckpoint.configuration) as { mirror?: typeof mirror }
      : undefined;
    if (previous?.mirror && (previous.mirror.scopeId !== mirror.scopeId || previous.mirror.keyEpoch > mirror.keyEpoch)) {
      throw new Error("Automation workspace mirror changed or regressed");
    }
    const fetcher = this.storageFetcher();
    const initialSnapshot = this.workspaceCheckpoint || this.history
      ? { empty: snapshot }
      : { snapshot: { ...snapshot, document: Array.from(this.admission().authorizedDocument) }, proofs: this.authorizations };
    const saved = this.workspaceCheckpoint;
    let staged = saved;
    let staging = true;
    const durable = this.workspaceCheckpointStore(configuration, ensureCurrent);
    const runtime = new BrowserWorkspaceRuntime<WorkspaceDocumentV2 | null>({
      workspace: this.workspaceId, config, initialSnapshot, policy: { evaluateWorkspace },
      storage: {
        read: async () => staging ? staged && { ...staged, configuration } : durable.read(),
        compareAndSet: async (revision, bytes) => {
          if (!staging) return durable.compareAndSet(revision, bytes);
          await ensureCurrent();
          if ((staged?.revision ?? 0) !== revision) return false;
          if (staged?.bytes !== bytes || staged.configuration !== configuration) {
            staged = { revision: crypto.randomUUID(), configuration, bytes };
          }
          return true;
        },
      },
      blobs: { readRange: async () => undefined, putStream: async () => { throw new Error("Automation cannot store workspace attachments"); } },
      connect: async () => { throw new Error("Automation mirror has no peer transport"); },
      handshake: () => undefined,
      rusty: {
        access: this.blind,
        objects: this.transport,
        fetch: async (url, init) => {
          await ensureCurrent();
          return (fetcher ?? automationPublicDeliveryHttp.request)(url, init);
        },
        storeReceipt: async ({ receipt, object, requestId, changeHashes }) => {
          await ensureCurrent();
          const covered = new Set(changeHashes);
          const applied = Object.fromEntries(Object.entries(this.applied).filter(([, event]) =>
            event.changeHash && covered.has(event.changeHash)));
          await this.transport.receiptVerified?.(receipt, object, requestId, applied);
        },
      },
    });
    if (this.workspaceCheckpoint) {
      if (previous?.mirror && previous.mirror.keyEpoch < mirror.keyEpoch) {
        await runtime.dispatch({ type: "mirrorRekey", previousEpoch: previous.mirror.keyEpoch, send: true });
      } else if (!previous?.mirror) {
        await runtime.dispatch({ type: "mirrorSnapshot" });
      }
      await runtime.dispatch({ type: "authority", snapshot });
      if (deliver && Object.values(this.applied).some(event => event.changeHash) && (await runtime.projection())?.id) {
        await queueAutomationChanges(runtime, this.profile, this.admission().authorizedDocument, this.authorizations);
      }
    } else if (!this.history) {
      await runtime.dispatch({ type: "mirrorSnapshot" });
    }
    if (!(await runtime.syncMirror(false)).complete) throw new Error("Automation workspace mirror is still catching up");
    if (!(await runtime.projection())?.id) throw new Error("Automation workspace mirror has no admitted genesis");
    const evidence = await readAutomationWorkspace(runtime, this.admission().authorizedDocument,
      this.history ? historyBaselineId(this.history.wire) : undefined);
    await ensureCurrent();
    const contentRevision = this.contentRevision;
    this.workspaceCheckpoint = staged;
    try {
      await this.applyWorkspaceProjection(evidence.document, evidence.proofs, this.authority, managementGuard, evidence.history);
      if (staged !== saved && this.contentRevision === contentRevision) await this.persistState();
    } catch (error) {
      this.workspaceCheckpoint = saved;
      throw error;
    }
    // The full read is admitted. Sending now journals each outbox change before any upload.
    staging = false;
    await ensureCurrent();
    if (!deliver) return;
    await queueAutomationChanges(runtime, this.profile, this.admission().authorizedDocument, this.authorizations);
    if (publishSnapshot) await runtime.dispatch({ type: "mirrorSnapshot" });
    if (!(await runtime.syncMirror()).complete) throw new Error("Automation workspace mirror delivery is pending");
    await ensureCurrent();
  }

  private async tryMesh(deliver: boolean): Promise<boolean> {
    try { await this.syncMesh(deliver); return true; }
    catch (error) {
      if (!(error instanceof MeshAutomationAccessError) || error.state !== "unavailable" || !this.storageConfig || this.retainedStorage) throw error;
      return false;
    }
  }

  private async confirmStorageAccess(verifyIssuer = true): Promise<void> {
    if (isStandingGrant(this.grant) || isMembershipGrant(this.grant) && this.storageConfig) {
      try {
        const credentials = await this.credentials();
        this.serviceCredential = await (verifyIssuer ? credentials.confirm() : credentials.get());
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
    if (!isStandingGrant(this.grant) && !isMembershipGrant(this.grant)) return;
    const { identity, device, certificate } = this.profile;
    if ((this.executionExpiry() ?? Infinity) <= Date.now() || this.grant.payload.accessEpoch !== this.authority.currentEpoch ||
        this.rawDocument && this.deviceRoleForRuntime({ ...identity, certificates: [certificate] }, device.deviceId, this.grant) !== "automation") {
      throw isMembershipGrant(this.grant) ? new MeshAutomationAccessError("denied") : new RustyAutomationAccessError("denied");
    }
  }

  private async syncMesh(deliver: boolean): Promise<void> {
    const { mesh, grant, profile, workspaceId } = this;
    if (!mesh || !this.transport.mesh || !isMembershipGrant(grant)) throw new MeshAutomationAccessError("unavailable");
    this.assertPersistence();
    let admittedPeer = false;
    const configuration = JSON.stringify(this.workspaceCheckpointConfiguration());
    try { await this.transport.mesh({ workspaceId, connection: structuredClone(mesh), authority: this.authority, profile, grant,
      archiveAuthority: this.scopeAuthoritySnapshot }, {
      checkpoint: this.workspaceCheckpointStore(configuration, () => this.assertActive()),
      baselineId: this.history ? historyBaselineId(this.history.wire) : undefined,
      ensureCurrent: () => this.assertActive(),
      read: async () => this.admission().authorizedDocument,
      readProofs: async () => normalizeWireAuthorizations(this.authorizations),
      readChat: async () => {
        const messages = this.chat?.messages.filter(value =>
          (value as { signed?: { payload?: { deviceId?: string } } })?.signed?.payload?.deviceId === profile.device.deviceId);
        return messages?.length ? { version: 1, messages, profiles: [], typing: [] } : undefined;
      },
      mergeChat: async chat => {
        const next = mergeOpaqueChat(this.chat, parseOpaqueChat(chat));
        if (canonicalizeJson(this.chat) === canonicalizeJson(next)) return;
        const previous = this.chat;
        this.replaceEvidence(this.rawDocument, this.authorizations, this.authority, next);
        try { await this.persistState(); }
        catch (error) { this.replaceEvidence(this.rawDocument, this.authorizations, this.authority, previous); throw error; }
      },
      applyProjection: async (bytes, proofs, authority, history) => {
        await this.applyWorkspaceProjection(bytes, proofs, authority, undefined, history);
        this.assertActive();
      },
    }, async peer => {
      admittedPeer = true;
      if (canonicalizeJson(peer.authority) !== canonicalizeJson(this.authority)) {
        const snapshot = this.workspaceProjection();
        snapshot.authorization = { ...snapshot.authorization, authority: mergeAuthority(peer.authority, this.authority) };
        await this.mergeWorkspaceProjection(snapshot);
      }
      this.assertActive();
      if (!deliver) return;
      const admitted = await this.revalidate();
      assertFullyAdmitted(admitted, decodeBlindBytes(this.rawDocument));
      const receipt = await peer.publish();
      await this.transport.meshReceiptVerified?.(receipt, this.applied);
      if (this.retainedStorage && this.pending) {
        // A verified publication on the replacement route covers the retained document.
        const previous = this.pending;
        this.pending = undefined;
        try { await this.persistState(); }
        catch (error) { this.pending = previous; throw error; }
      }
    }); }
    catch (error) {
      if (admittedPeer || error instanceof MeshAutomationAccessError) throw error;
      throw new MeshAutomationAccessError("unavailable", error);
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
    const previous = this.sealedAdmission;
    await this.refreshAdmissionCheckpoint();
    try { await this.persistHook(this.serialize()); }
    catch (error) { this.sealedAdmission = previous; throw error; }
  }

  private async refreshAdmissionCheckpoint(): Promise<void> {
    const cached = this.cachedAdmission();
    this.sealedAdmission = cached && await sealReplicaAdmission(WasmTincanbanAdmission.causalAdmissionPolicyId(),
      this.profile, this.admissionEvidence(), cached.result);
  }

  private admissionEvidence() {
    const { workspaceId, rawDocument, authorizations, authority, history, historyUsage, scopeAuthoritySnapshot, grant, bindings, definition } = this;
    return replicaAdmissionEvidence({ workspaceId, rawDocument, authorizations, authority, history, historyUsage, scopeAuthoritySnapshot,
      grant, bindings, definition }, this.profile);
  }
}

function replicaAdmissionEvidence(value: Pick<SerializedReplica, "workspaceId" | "rawDocument" | "authorizations" |
  "authority" | "history" | "historyUsage" | "scopeAuthoritySnapshot" | "grant" | "bindings" | "definition">, profile: LocalProfile,
  legacy = false) {
  const { workspaceId, rawDocument, authorizations, authority, history, historyUsage, scopeAuthoritySnapshot, grant, bindings, definition } = value;
  return { workspaceId, rawDocument, authorizations, authority, history: history ?? null, scopeAuthoritySnapshot: scopeAuthoritySnapshot ?? null,
    ...(legacy ? {} : { historyUsage: historyUsage ?? null }),
    grant, bindings, definition: definition ?? null, identity: profile.identity, device: profile.device, certificate: profile.certificate };
}

type StoredReplicaAdmission = WorkspaceAdmissionResult & { retainedUsage?: ActiveHistoryUsage };

async function openStoredReplicaAdmission(value: SerializedReplica, profile: LocalProfile): Promise<StoredReplicaAdmission | undefined> {
  const classification = await openReplicaAdmission(WasmTincanbanAdmission.causalAdmissionPolicyId(), profile,
    replicaAdmissionEvidence(value, profile, value.admissionCache?.payload.version === 1), value.admissionCache);
  if (!classification) return;
  const bytes = decodeBlindBytes(value.rawDocument);
  const document = Automerge.load<WorkspaceDocumentV2>(bytes);
  try {
    if (document.id !== value.workspaceId) return;
    const hashes = classification.decisions.map(decision => decision.hash);
    const heads = Automerge.getHeads(document);
    const consistent = classification.authorizedHeads
      ? canonicalizeJson([...classification.authorizedHeads].sort()) === canonicalizeJson([...heads].sort())
      : canonicalizeJson(Automerge.getChangesMetaSince(document, []).map(change => change.hash).sort()) === canonicalizeJson([...hashes].sort());
    if (!consistent) return;
    return { decisions: classification.decisions, neededHashes: hashes, admittedHashes: hashes,
      authorityIdentity: admissionAuthorityIdentity(value.authority),
      ...(value.admissionCache?.payload.version === 2 ? { retainedUsage: value.historyUsage } : {}),
      verifiedAuthorizations: value.authorizations, authorizationEvidence: value.authorizations,
      quarantinedHashes: [], pendingHashes: [], authorizedDocument: bytes, authorizedHeads: heads };
  } finally { Automerge.free(document); }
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
  if (!scope || bindings.boardId !== scope.boardId || canonicalizeJson(bindings.columns) !== canonicalizeJson(scope.columns)) {
    throw new Error("Automation field and board bindings differ from the signed scope");
  }
  const fieldIds = Object.values(bindings.fieldIds);
  if (fieldIds.some(field => typeof field !== "string" || !field) || new Set(fieldIds).size !== fieldIds.length ||
    canonicalizeJson([...fieldIds].sort()) !== canonicalizeJson([...scope.fieldIds].sort())) {
    throw new Error("Automation fields differ from the signed scope");
  }
}

async function restoreSerializedHistory(value: SerializedReplica, ensureCurrent: () => void): Promise<WasmVerifiedReceivedHistoryBaseline | undefined> {
  if (!value.history) return undefined;
  const anchor = validateWorkerHistoryAuthority(value.scopeAuthoritySnapshot, value.workspaceId);
  return restoreWorkerHistoryBasis(value.history, value.workspaceId, anchor, ensureCurrent, ensureCurrent, value.blind);
}

async function parseManagementReplica(serialized: string, persist: unknown): Promise<SerializedReplica> {
  await initializeAutomerge();
  if (!persist) throw new Error("Automation management requires durable replica persistence");
  if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024) throw new Error("Serialized automation replica is too large");
  return JSON.parse(serialized) as SerializedReplica;
}

async function validateSerialized(value: SerializedReplica, profile: LocalProfile,
  purpose: "restore" | "renewal" | "management", recover?: (epoch: number) => StoredReplicaAdmission): Promise<StoredReplicaAdmission> {
  if (!value || ![1, 2, 3, 4, 5, 6].includes(value.version) || (!value.blind && !value.mesh) ||
    value.grant?.payload?.role !== "automation" || value.grant.payload.personId !== profile.identity.personId ||
    !value.rawDocument || !Array.isArray(value.authorizations) || !value.authority || !value.applied || typeof value.applied !== "object") {
    throw new Error("Serialized automation replica is invalid");
  }
  const keys = value.blind ? validateStorageConfig(value.blind, value.workspaceId) : undefined;
  if (value.history ? value.version !== 5 && value.version !== 6 : value.version === 5 || (keys?.historicalContentKeyVariants ? value.version !== 4 && value.version !== 6 : value.version === 4 || (value.version === 3) !== Boolean(keys?.historicalContentKeys) && value.version !== 6)) {
    throw new Error("Worker key history requires its complete compatible reader version");
  }
  const baselineId = value.history ? historyBaselineId(value.history.wire) : null;
  if (value.version === 6 ? !parseActiveHistoryUsage(value.historyUsage, baselineId) : value.historyUsage !== undefined) {
    throw new Error("Worker active history progress requires a compatible reader version");
  }
  if (value.version === 2 && !value.definition || value.version === 1 && value.definition ||
    value.tombstoned !== undefined && value.tombstoned !== true) throw new Error("Serialized automation contract version is invalid");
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
  const epoch = value.grant.payload.accessEpoch;
  if (typeof epoch !== "number") throw new Error("Serialized automation grant epoch is missing");
  const admission = await openStoredReplicaAdmission(value, profile) ?? recover?.(epoch);
  if (!admission) throw new AutomationAdmissionCheckpointUnavailable();
  const owner = purpose === "restore" ? value.authority.currentOwner : issuerAtAdmittedEpoch(value.authority, epoch);
  if (!owner?.personId || !owner.publicKey || await publicKeyId(owner.publicKey) !== owner.personId ||
    purpose === "restore" && value.grant.payload.accessEpoch !== value.authority.currentEpoch) {
    throw new Error("Serialized automation authority is invalid or expired");
  }
  const verifyGrant = (issuer: typeof owner) =>
    verifyExecutionGrant(value.grant, value.workspaceId, profile.identity.personId, issuer, value.blind, value.definition);
  let verifiedOwner = owner;
  try { await verifyGrant(owner); }
  catch (error) {
    if (purpose !== "restore" || !isMembershipGrant(value.grant)) throw error;
    // The local checkpoint already sealed the ownership evidence. Older
    // replicas could drop a signing device from the current owner's list.
    const retained = issuerAtAdmittedEpoch(value.authority, epoch);
    if (retained.personId !== owner.personId || retained.publicKey !== owner.publicKey) throw error;
    const certificates = new Map([...owner.certificates, ...retained.certificates]
      .map(certificate => [certificate.signature, certificate]));
    if (certificates.size <= owner.certificates.length) throw error;
    verifiedOwner = { ...owner, certificates: [...certificates.values()] };
    await verifyGrant(verifiedOwner);
  }
  if (value.definition) await validateDefinitionProof(value.definition, value.workspaceId, value.grant, verifiedOwner);
  if (verifiedOwner !== owner) {
    value.authority = { ...value.authority, currentOwner: verifiedOwner };
    admission.authorityIdentity = admissionAuthorityIdentity(value.authority);
  }
  return admission;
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
  if (definition.payload.typeVersion !== grant.payload.automation!.version) throw new Error("Automation definition version does not match its grant");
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
  return authorityCertificateEvidence([], known ? [incoming.currentOwner, known.currentOwner] : [incoming.currentOwner]);
}

function normalizeBundle(bundle: IncomingAuthorizationBundle, records: WorkspaceChangeAuthorization[]): IncomingAuthorizationBundle {
  const flattened = bundle.version === 1 ? bundle.records : bundle.pages.flat();
  return { version: 1, records: mergeAuthorizationRecords(records, flattened as WorkspaceChangeAuthorization[]), authority: bundle.authority };
}

function normalizeWireAuthorizations(records: WorkspaceChangeAuthorization[]): WorkspaceChangeAuthorization[] {
  return records.map(({ grant, ...record }) => grant ? { ...record, grant } : record);
}

function sameAttachmentLocators(left: AttachmentLocator[], right: AttachmentLocator[]): boolean {
  return left.length === right.length && left.every((locator, index) => locator.blobId === right[index]?.blobId &&
    locator.transferId === right[index]?.transferId && locator.manifestId === right[index]?.manifestId);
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

function mergeDocuments(leftBytes: Uint8Array, rightBytes: Uint8Array, actorId: string): Uint8Array {
  const left = Automerge.load<WorkspaceDocumentV2>(leftBytes, { actor: actorId });
  try { return Automerge.save(Automerge.loadIncremental(left, rightBytes)); }
  finally { Automerge.free(left); }
}

function assertFullyAdmitted(admission: ReturnType<typeof computeWorkspaceAdmission>, source: Uint8Array): void {
  if (admission.pendingHashes.length || admission.quarantinedHashes.length || admission.admittedHashes.length !== admission.neededHashes.length) {
    throw new Error("Initial snapshot contains changes that are not fully authorized");
  }
  if (!admission.neededHashes.length && source.length === 0) throw new Error("Initial workspace snapshot is empty");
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

function isCheckpointGenerationRequired(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "checkpoint_generation_required" && "status" in error && error.status === 409;
}
