import { createHash } from "node:crypto";
import * as Y from "yjs";
import { detachedYdocEdit, YdocPendingEdits, type YdocPendingEdit } from "./ydocPendingEdits";
import { isWellFormedUtf16, Utf16Ledger } from "./utf16Ledger";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import {
  CURRENT_READING,
  keepsFileSpelling,
  markdownToYDoc,
  NoteDoesNotFitError,
  yDocToMarkdown,
} from "@dohc/ydoc-projection";
import { EngineRequestDeadlineError, EngineRequestError } from "../daemon/engineClient";
import {
  DaemonRefusalError,
  isDaemonReconnectError,
  isEngineStoreBusyRefusal,
  isYdocUpdateAdmissionRefusal,
  isTransientEngineRefusal,
  isYdocRemoteUpdatesPendingRefusal,
  isMarkdownWriteHeldRefusal,
  isYdocSessionNotFoundRefusal,
  WorkspaceDaemonRequester,
  YdocUpdateNotRecordedError,
  type DaemonRequesterClient,
} from "../live/daemonLiveAdapter";
import type { Event, Request, Response, WorkspaceHandle } from "../protocol";
import { VERSIONED_METHOD, decodeVersionedResult } from "../versioned/versionedWireContract";
import {
  YDOC_EVENT,
  YDOC_METHOD,
  type PutSceneAssetResult,
  type SceneAssetFile,
  decodeYdocRemoteUpdatePayload,
  decodeYdocResult,
  type ChangeAttributionWire,
  type YdocCloseParams,
  type YdocContentKind,
  type ArtifactAssetDescriptor,
  type YdocEvictParams,
  type YdocOpenParams,
  type YdocRecordUpdateParams,
  type YdocRecordUpdateResult,
  type YdocSettleParams,
  type YdocSettleResult,
  type YdocOwnerDraft,
} from "./ydocWireContract";

const LOCAL_EDITOR_ORIGIN: unique symbol = Symbol("dohc.workspaceEngineClient.localEditorOrigin");
const ORIGINAL_REPLAY_ORIGIN = Symbol("dohc.workspaceEngineClient.originalReplayOrigin");

export const ENGINE_DELIVERED_ORIGIN: unique symbol = Symbol(
  "dohc.workspaceEngineClient.engineDeliveredOrigin",
);

/**
 * The file head a remote update was read with: a resync's head, or a settle's
 * head when `committed` says this session's own save wrote it. A head with no
 * `sha256` installs state whose head is unknown until a resync pairs one with
 * it. An update without a head is a delta the engine sent with none.
 */
export interface YdocDeliveredHead {
  sha256?: string | null;
  committed?: true;
}

// A delivery that changed nothing in the document but still carries a head.
const EMPTY_UPDATE = new Uint8Array([0, 0]);

const WITNESS_KEYS = [
  "dohcMarkdownSource",
  "dohcMarkdownSourceSha256",
  "dohcMarkdownSourceProjectionSha256",
] as const;

// The saved source the document records, which a lossy-note check reads with the head.
function sourceWitness(doc: Y.Doc): unknown[] {
  const meta = doc.getMap("meta");
  return WITNESS_KEYS.map((key) => meta.get(key));
}

function sameWitness(left: unknown[], right: unknown[]): boolean {
  return left.every((value, index) => value === right[index]);
}

export interface EngineTransport extends DaemonRequesterClient {
  onEvent(handler: (event: Event) => void): () => void;
}

export type YdocAdapterErrorCode =
  | "acknowledged-state-missing"
  | "invalid-update"
  | "lineage-changed"
  | "missing-response-blob"
  | "note-does-not-fit"
  | "response-mismatch"
  | "resync-needed"
  | "seed-not-permitted"
  | "session-closed"
  | "session-quarantined";

export class YdocAdapterError extends Error {
  readonly code: YdocAdapterErrorCode;

  constructor(code: YdocAdapterErrorCode, message: string) {
    super(message);
    this.name = "YdocAdapterError";
    this.code = code;
  }
}

export class YdocOwnerDraftPendingError extends Error {
  constructor(readonly draft: YdocOwnerDraft) {
    super("Saved locally. The shared file update is pending.");
    this.name = "YdocOwnerDraftPendingError";
  }
}

export const YDOC_OPEN_DEADLINE_MS = 5_000;

/**
 * `ydoc.open` did not land inside YDOC_OPEN_DEADLINE_MS.
 *
 * TERMINAL for the caller's open, and deliberately not a transport error: the
 * daemon accepted the request, so re-issuing it costs another full deadline
 * against a daemon that is already not answering. The surface answers the same
 * read-only "the engine may still hold this document" state it answers for a
 * spent retry budget, with the user's own retry.
 *
 * The open may have completed daemon-side, with only its reply queued behind
 * other output — so this refusal can discard the only copy of a live session
 * id. Nothing here can release that session: `ydoc.close` needs the id, and no
 * RPC addresses a session by path. What keeps that safe is the daemon's own
 * refusal, `ydoc-session-busy`, which every later open of the path answers and
 * which is read-only too (isEngineWorkspaceOpenRefusedError). The session
 * itself goes when the workspace closes.
 */
export class YdocOpenTimedOutError extends Error {
  readonly path: string;
  // The limit is the constant, never an argument: one number reaches the wire,
  // the daemon and this message, and a caller cannot report a bound it did not
  // send.
  readonly limitMs = YDOC_OPEN_DEADLINE_MS;
  readonly waitedMs: number;

  constructor(path: string, waitedMs: number, cause: unknown) {
    super(
      `Rust engine did not answer ydoc.open for ${path}. ` +
        `The ydoc.open deadlineMs limit of ${YDOC_OPEN_DEADLINE_MS}ms was reached: ` +
        `the caller waited ${waitedMs}ms. ` +
        `The daemon may still hold this document; open it again.`,
      { cause },
    );
    this.name = "YdocOpenTimedOutError";
    this.path = path;
    this.waitedMs = waitedMs;
  }
}

// The bound has two clocks, because both sides honour the same number: this
// client's timer, and the daemon's supervisor answering DEADLINE_EXCEEDED for
// the deadline the request carried. Whichever reports first, the open did not
// land inside the bound and the document is in the same state — so the caller
// gets one refusal rather than two, only one of which the surface knows how to
// answer.
function isYdocOpenDeadlineFailure(error: unknown): boolean {
  return (
    error instanceof EngineRequestDeadlineError ||
    (error instanceof EngineRequestError && error.wireError?.code === "DEADLINE_EXCEEDED") ||
    (error instanceof DaemonRefusalError && error.wireCode === "DEADLINE_EXCEEDED")
  );
}

export class IllFormedUtf16EditError extends YdocAdapterError {
  constructor() {
    super(
      "invalid-update",
      "The local Y.Doc edit contains ill-formed UTF-16 text or crosses a surrogate-pair boundary.",
    );
    this.name = "IllFormedUtf16EditError";
  }
}

export class YdocSessionQuarantinedError extends YdocAdapterError {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      "session-quarantined",
      "The Y.Doc session is quarantined after a local update could not be safely journaled.",
    );
    this.name = "YdocSessionQuarantinedError";
    this.cause = cause;
  }
}

export type YdocResyncReason =
  | "event-decode-failed"
  | "event-sequence-gap"
  | "session-generation-changed"
  | "native-state-changed";

export class YdocResyncNeededError extends YdocAdapterError {
  readonly reason: YdocResyncReason;
  readonly event: Event;
  override readonly cause: unknown;

  constructor(input: { reason: YdocResyncReason; event: Event; cause?: unknown }) {
    super(
      "resync-needed",
      `The Y.Doc session is stale (${input.reason}); engine resynchronization is required.`,
    );
    this.name = "YdocResyncNeededError";
    this.reason = input.reason;
    this.event = input.event;
    this.cause = input.cause;
  }
}

export class RemoteYdocApplyError extends YdocAdapterError {
  readonly attemptedUpdate: Uint8Array;
  readonly postAttemptStateUpdate: Uint8Array;
  override readonly cause: unknown;

  constructor(input: {
    attemptedUpdate: Uint8Array;
    postAttemptStateUpdate: Uint8Array;
    cause: unknown;
  }) {
    super("invalid-update", "An engine-delivered Y.Doc update failed during local application.");
    this.name = "RemoteYdocApplyError";
    this.attemptedUpdate = input.attemptedUpdate;
    this.postAttemptStateUpdate = input.postAttemptStateUpdate;
    this.cause = input.cause;
  }
}

export interface OpenYdocAdapterSessionInput {
  allowLossySourceSha256?: string;
  workspace: WorkspaceHandle;
  versionId: string;
  path: string;
  expectedObjectId?: string;
  contentKind?: YdocContentKind;
  // An object with no durable CRDT lineage is normally seeded from its
  // artifact content. Set false when the caller already holds the canonical
  // state and will replay it: a seed carries a fresh client id, so merging it
  // into a populated doc appends a second copy of the file instead of
  // resuming it. Callers that pass false own re-establishing the content.
  seedAbsentLineage?: boolean;
  buildExactRichdocSeed?: (markdown: string, clients: SeedClients) => Promise<Uint8Array>;
  // A seed past the engine's in-band cap arrives as a blob, read in this
  // workspace, when it is at most `maxBytes`. Without it, such a seed refuses
  // the open.
  largeSeed?: LargeSeedReading;
  // An owner's list of pending edits, kept across its sessions. A lineage
  // change leaves them to the owner. Without it, the session keeps its own.
  pendingEdits?: YdocPendingEdits;
}

const validClient = (id: number | undefined): id is number =>
  id !== undefined && Number.isInteger(id) && id >= 1 && id <= 0xffff_ffff;

/** The clients the engine names for a file's seed, one for each shape the seed can take. */
export type SeedClients = {
  seedClientId?: number | undefined;
  reshapedSeedClientId?: number | undefined;
};

// A rich document whose file keeps a short link or escaped punctuation seeds under its own
// client, so one client never names both that seed and the one an older build makes from it.
function seedClientOf(clients: SeedClients, reshaped: boolean): number {
  const id = reshaped ? clients.reshapedSeedClientId : clients.seedClientId;
  if (!validClient(id))
    throw new YdocAdapterError(
      "response-mismatch",
      "The engine returned seed content without a valid seed client id.",
    );
  return id;
}

export interface LargeSeedReading {
  workspaceId: string;
  maxBytes: number;
}

const DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL = Symbol.for(
  "dohc.workspaceEngineClient.defaultRichdocSeedBuilder",
);
// Notes below ~32 KiB seed in under one frame (~15 ms) synchronously on main,
// avoiding cold worker startup and FIFO queue head-of-line delay while holding
// the daemon lease.
export const DEFAULT_RICHDOC_WORKER_SEED_MIN_CHARS = 32_768;

type RichdocSeedWorkerError = {
  readonly seedError: "note-does-not-fit" | "response-mismatch";
  readonly message: string;
};

type DefaultRichdocSeedBuilder = (
  markdown: string,
  clients: SeedClients,
) => Promise<Uint8Array | RichdocSeedWorkerError>;

type GlobalSeedSlot = typeof globalThis & {
  [DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL]?: DefaultRichdocSeedBuilder;
};

/**
 * Registers the process-wide off-main-thread richdoc seed builder used for
 * large local note opens (`>= DEFAULT_RICHDOC_WORKER_SEED_MIN_CHARS`) when
 * `buildExactRichdocSeed` is not passed. Returns an identity-safe disposer.
 */
export function registerDefaultRichdocSeedBuilder(builder: DefaultRichdocSeedBuilder): () => void {
  const slot = globalThis as GlobalSeedSlot;
  if (
    slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] !== undefined &&
    slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] !== builder
  ) {
    throw new Error("A default richdoc seed builder is already registered.");
  }
  slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] = builder;
  return () => {
    if (slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] === builder) {
      delete slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL];
    }
  };
}

async function resolveDefaultRichdocSeed(
  markdown: string,
  clients: SeedClients,
): Promise<Uint8Array> {
  if (markdown.length < DEFAULT_RICHDOC_WORKER_SEED_MIN_CHARS) {
    return buildRichdocSeed(markdown, clients);
  }
  const builder = (globalThis as GlobalSeedSlot)[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL];
  if (!builder) {
    return buildRichdocSeed(markdown, clients);
  }
  const result = await builder(markdown, clients);
  if (result instanceof Uint8Array) return result;
  if (result.seedError === "note-does-not-fit") {
    throw new NoteDoesNotFitError();
  }
  throw new YdocAdapterError("response-mismatch", result.message);
}

/**
 * A file's seed keeps its short links and escaped punctuation, under the client for the shape it
 * takes. Reading the file to choose is part of the build, so a relay that builds seeds in an
 * isolated process reads it there.
 */
export function buildRichdocSeed(markdown: string, clients: SeedClients): Uint8Array {
  const clientID = seedClientOf(clients, keepsFileSpelling(markdown));
  const doc = markdownToYDoc(markdown, { clientID, ...CURRENT_READING });
  try {
    let projection: string | undefined;
    try {
      projection = yDocToMarkdown(doc);
    } catch {
      // Imports the serializer cannot read carry no source witness.
    }
    if (projection !== undefined && projection !== markdown) {
      const meta = doc.getMap("meta");
      meta.set("dohcMarkdownSource", markdown);
      meta.set("dohcMarkdownSourceSha256", createHash("sha256").update(markdown).digest("hex"));
      meta.set(
        "dohcMarkdownSourceProjectionSha256",
        createHash("sha256").update(projection).digest("hex"),
      );
    }
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

export interface ApplyLocalUpdateOptions {
  actorOriginId?: string;
  /** Declared write provenance the engine records beside the actor origin. */
  attribution?: ChangeAttributionWire;
  /** Server delivery retains this declaration for canonical automation admission. */
  trustedAutomationDraft?: boolean;
  /**
   * The wire idempotency key for this update's recordUpdate request, in
   * place of the session-generated one. An automation run's write carries
   * its claim id here, so a re-run handler's identical write dedupes
   * engine-side instead of journaling twice.
   */
  idempotencyKey?: string;
  /** This update as an edit already in the session's list, sent with its own options. */
  pendingEdit?: YdocPendingEdit;
}

export interface YdocLocalTextEdit {
  root: "plainText";
  index: number;
  insert?: string;
  deleteLength?: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function base64ToBytes(value: string): Uint8Array {
  if (
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new YdocAdapterError("invalid-update", "Invalid base64 Y.Doc update.");
  }
  return Buffer.from(value, "base64");
}

function declareDohcRootSchema(doc: Y.Doc, contentKind?: YdocContentKind): void {
  doc.getMap("frontmatter");
  doc.getMap("meta");
  doc.getXmlFragment("body");
  doc.getText("plainText");
  if (contentKind === "scene") {
    doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions);
    doc.getMap(EXCALIDRAW_SCENE_ROOTS.appState);
    doc.getMap(EXCALIDRAW_SCENE_ROOTS.assets);
  }
}

function createPlaintextSeedDoc(content: string, clientID: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  declareDohcRootSchema(doc);
  if (content.length > 0) doc.getText("plainText").insert(0, content);
  return doc;
}

function isInsideSurrogatePair(value: string, index: number): boolean {
  if (index <= 0 || index >= value.length) return false;
  const previous = value.charCodeAt(index - 1);
  const current = value.charCodeAt(index);
  return previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff;
}

function assertTextEditIsValid(text: string, edit: YdocLocalTextEdit): void {
  const deleteLength = edit.deleteLength ?? 0;
  if (
    !Number.isSafeInteger(edit.index) ||
    edit.index < 0 ||
    !Number.isSafeInteger(deleteLength) ||
    deleteLength < 0 ||
    edit.index + deleteLength > text.length
  ) {
    throw new YdocAdapterError(
      "invalid-update",
      "The local Y.Text edit range is outside the current UTF-16 content.",
    );
  }
  if (edit.insert !== undefined && !isWellFormedUtf16(edit.insert)) {
    throw new IllFormedUtf16EditError();
  }
  if (
    isInsideSurrogatePair(text, edit.index) ||
    isInsideSurrogatePair(text, edit.index + deleteLength)
  ) {
    throw new IllFormedUtf16EditError();
  }
}

interface LocalRecordCapture {
  readonly options: ApplyLocalUpdateOptions | undefined;
  readonly pendingEdit?: YdocPendingEdit;
  readonly seedUpdate: boolean;
  readonly originalUpdate?: Uint8Array;
  operation?: Promise<YdocRecordUpdateResult | undefined>;
  rejection?: Error;
}

// The document a run of local records was made on, within one lineage claim.
// Once the lineage changes, the generation is refused and none of its records
// reach the engine again. A lineage replacement starts the next generation.
interface DocumentGeneration {
  refusal?: YdocAdapterError;
}

const LINEAGE_CHANGED_WHILE_RECORDING =
  "The document lineage changed while the edit was being recorded. The edit remains in this editor and was not applied to the winning lineage.";
const LIVE_EDITING_LEFT =
  "Live editing of this document ended while the edit was being recorded. The edit remains in this editor and was not applied to the document.";

export function isLineageChange(error: unknown): boolean {
  return error instanceof YdocAdapterError && error.code === "lineage-changed";
}

export class YdocAdapterSession {
  private activeDoc!: Y.Doc;
  private utf16!: Utf16Ledger;
  get doc(): Y.Doc {
    return this.activeDoc;
  }
  initialUpdate: Uint8Array;
  readonly objectId: string;
  readonly path: string;
  readonly contentKind: YdocContentKind;
  private activeArtifactAssets: readonly ArtifactAssetDescriptor[];
  get artifactAssets(): readonly ArtifactAssetDescriptor[] {
    return this.activeArtifactAssets;
  }
  readonly workspace: WorkspaceHandle;
  readonly sessionId: string;
  // Whether the ENTERED VERSION has a committed snapshot for this path.
  // Set by openSession; read by the open consumer, which owns the
  // create-or-refuse decision.
  head: "present" | "absent" = "present";
  // The file head the document's state was installed with. Undefined from a
  // delta that changed the source witness until a resync pairs them again.
  headSha256: string | null | undefined = null;
  // Whether the daemon resumed durable CRDT state for this object. Read with
  // `head`, never instead of it: a crash-orphaned draft the daemon resurrects
  // is lineage-existing and head-absent, and its CRDT rows are the only copy
  // of those edits — refusing it would strand them and wedge the lease on an
  // unsettled close.
  lineage: "existing" | "absent" = "existing";
  // Whether that resumed state holds updates the workspace file may not: a
  // crash between an edit and its settle, or a remote update drained at open.
  unsettled = false;
  keptEditsPath: string | null = null;
  newNoteSchemaVersion: 1 | 2 = 1;
  lineageClaimId: string | null;
  // Whether this device claimed the lineage from its own unclaimed history,
  // as of the last open or resync.
  lineageOriginatedHere: boolean;

  private readonly adapter: YdocLiveAdapter;
  private closed = false;
  private seedReserved = false;
  private lastSettledSha: string | null = null;
  private recordChain: Promise<void> = Promise.resolve();
  private activeLocalRecordCapture: LocalRecordCapture | null = null;
  // Contract: an observer-detected local hazard is reject-and-quarantine.
  // Structured text edits reject before a transaction and do not quarantine.
  // Whether a transient refusal left the engine behind this document. Owned
  // by the session because the session is what the engine refused, and read
  // by close() to decide whether releasing would discard the only copy.
  private quarantinedError: YdocSessionQuarantinedError | null = null;
  private staleError: YdocAdapterError | null = null;
  private resyncPending: Promise<Uint8Array> | null = null;
  // The resync in flight read its state too early and must run once more.
  private resyncAgain = false;
  // Counts state installs, so a settle can tell one landed while it ran.
  private installs = 0;
  // Settles in flight. State installed meanwhile goes without its head, and
  // the settle reads the pair again once it returns.
  private settling = 0;
  // A settle whose receipt that state held back: the head it wrote and the
  // source it wrote over, for the paired read to confirm.
  private settled: { sha256: string; witness: unknown[] } | null = null;
  // The head of the resync state being applied, until a listener receives it.
  private pairedHead: YdocDeliveredHead | null = null;
  private generation: DocumentGeneration = {};
  private nextLocalUpdateSeq = 1;
  private readonly pendingEdits: YdocPendingEdits;
  private readonly ownsPendingEdits: boolean;
  // The edits this session applied, by the generation that took them. It
  // sends only those its current generation took.
  private readonly taken = new WeakMap<YdocPendingEdit, DocumentGeneration>();
  // Seeds and recovery bases, which carry the seed flag and stay out of the list.
  private readonly seeds = new WeakSet<YdocPendingEdit>();
  private acknowledgedDoc = new Y.Doc();
  ownerDraft: YdocOwnerDraft | undefined;
  private readonly remoteUpdateListeners = new Set<
    (update: Uint8Array, head?: YdocDeliveredHead) => void
  >();
  private readonly durableLocalChangeListeners = new Set<() => void>();
  private readonly settlementWantedListeners = new Set<() => void>();
  private readonly ownerDraftChangedListeners = new Set<() => void>();
  private readonly remoteApplyErrorListeners = new Set<(error: RemoteYdocApplyError) => void>();
  private readonly resyncNeededListeners = new Set<(error: YdocResyncNeededError) => void>();
  private readonly sessionErrorListeners = new Set<(error: unknown) => void>();
  private readonly lineageReplacementListeners = new Set<
    (doc: Y.Doc, recoveredPaths: string[], head?: YdocDeliveredHead) => void
  >();
  private readonly retiredDocs = new Set<Y.Doc>();

  constructor(
    adapter: YdocLiveAdapter,
    workspace: WorkspaceHandle,
    sessionId: string,
    input: {
      objectId: string;
      path: string;
      contentKind: YdocContentKind;
      initialUpdate: Uint8Array;
      artifactAssets?: readonly ArtifactAssetDescriptor[];
      lineageClaimId: string | null;
      lineageOriginatedHere: boolean;
      ownerDraft?: YdocOwnerDraft;
      pendingEdits?: YdocPendingEdits;
    },
  ) {
    this.adapter = adapter;
    this.ownsPendingEdits = input.pendingEdits === undefined;
    this.pendingEdits = input.pendingEdits ?? new YdocPendingEdits();
    this.workspace = workspace;
    this.sessionId = sessionId;
    this.objectId = input.objectId;
    this.path = input.path;
    this.contentKind = input.contentKind;
    this.activeArtifactAssets = input.artifactAssets ?? [];
    this.initialUpdate = input.initialUpdate;
    this.lineageClaimId = input.lineageClaimId;
    this.lineageOriginatedHere = input.lineageOriginatedHere;
    this.ownerDraft = input.ownerDraft;
    const doc = new Y.Doc();
    declareDohcRootSchema(doc, this.contentKind);
    Y.applyUpdate(doc, this.initialUpdate, ENGINE_DELIVERED_ORIGIN);
    declareDohcRootSchema(this.acknowledgedDoc, this.contentKind);
    Y.applyUpdate(this.acknowledgedDoc, this.initialUpdate);
    this.activate(doc);
  }

  private activate(doc: Y.Doc): void {
    this.activeDoc = doc;
    this.utf16 = new Utf16Ledger(doc);
    doc.on("update", this.handleDocUpdate);
  }

  private deactivate(): Y.Doc {
    this.activeDoc.off("update", this.handleDocUpdate);
    this.utf16.dispose();
    return this.activeDoc;
  }

  canonicalSource(): "ydoc" {
    return "ydoc";
  }

  applyLocalUpdate(
    update: Uint8Array,
    options?: ApplyLocalUpdateOptions,
  ): Promise<YdocRecordUpdateResult | undefined> {
    const original = new Uint8Array(update);
    return this.runLocalMutation(
      () => Y.applyUpdate(this.doc, original, LOCAL_EDITOR_ORIGIN),
      options,
      false,
      original,
    );
  }

  // Only the owner may replay originals already validated in its prior session.
  replayLocalUpdate(
    update: Uint8Array,
    options?: ApplyLocalUpdateOptions,
  ): Promise<YdocRecordUpdateResult | undefined> {
    this.assertRecordable();
    Y.applyUpdate(this.doc, update, ORIGINAL_REPLAY_ORIGIN);
    const { pendingEdit, ...recordOptions } = options ?? {};
    return this.enqueueRecordUpdate(update, recordOptions, false, pendingEdit);
  }

  async reestablishAcknowledgedState(update: Uint8Array): Promise<void> {
    this.assertRecordable();
    const vector = Y.decodeStateVector(Y.encodeStateVector(this.acknowledgedDoc));
    const required = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
    if ([...required].every(([client, clock]) => (vector.get(client) ?? 0) >= clock)) return;
    await this.requestRecoveryBase(update);
    Y.applyUpdate(this.doc, update, ORIGINAL_REPLAY_ORIGIN);
  }

  private async requestRecoveryBase(update: Uint8Array): Promise<void> {
    if (this.lineage !== "absent") {
      throw new YdocAdapterError(
        "acknowledged-state-missing",
        "The engine is missing acknowledged document state. Recovery cannot replace an existing lineage.",
      );
    }
    const base = detachedYdocEdit(
      update,
      `${this.sessionId}:recovery-base:${this.nextLocalUpdateSeq++}`,
    );
    this.seeds.add(base);
    try {
      await this.requestRecordUpdate(base);
    } catch (error) {
      if (!isYdocUpdateAdmissionRefusal(error)) throw error;
      throw new YdocAdapterError(
        "acknowledged-state-missing",
        "The engine refused to restore acknowledged document state. Reopen the file to recover your edits.",
      );
    }
  }

  applySeedUpdate(update: Uint8Array): Promise<YdocRecordUpdateResult | undefined> {
    if (this.lineage !== "absent" || this.seedReserved) {
      throw new YdocAdapterError("seed-not-permitted", "The session already has existing lineage.");
    }
    this.assertOpen();
    if (this.installs !== 0) {
      throw new YdocAdapterError(
        "seed-not-permitted",
        "The session received remote state while preparing its seed.",
      );
    }
    this.seedReserved = true;
    try {
      return this.runLocalMutation(
        () => Y.applyUpdate(this.doc, update, LOCAL_EDITOR_ORIGIN),
        undefined,
        true,
      ).catch((error: unknown) => {
        this.seedReserved = false;
        throw error;
      });
    } catch (error) {
      this.seedReserved = false;
      throw error;
    }
  }

  applyLocalEdit(
    mutator: (doc: Y.Doc) => void,
    options?: ApplyLocalUpdateOptions,
  ): Promise<YdocRecordUpdateResult | undefined> {
    return this.runLocalMutation(() => {
      this.doc.transact(() => mutator(this.doc), LOCAL_EDITOR_ORIGIN);
    }, options);
  }

  applyLocalTextEdit(
    edit: YdocLocalTextEdit,
    options?: ApplyLocalUpdateOptions,
  ): Promise<YdocRecordUpdateResult | undefined> {
    this.assertRecordable();
    const text = this.doc.getText(edit.root);
    const current = text.toString();
    assertTextEditIsValid(current, edit);
    return this.runLocalMutation(() => {
      this.doc.transact(() => {
        const deleteLength = edit.deleteLength ?? 0;
        if (deleteLength > 0) text.delete(edit.index, deleteLength);
        if (edit.insert !== undefined && edit.insert.length > 0) {
          text.insert(edit.index, edit.insert);
        }
      }, LOCAL_EDITOR_ORIGIN);
    }, options);
  }

  private enqueueRecordUpdate(
    update: Uint8Array,
    options?: ApplyLocalUpdateOptions,
    seedUpdate = false,
    pendingEdit?: YdocPendingEdit,
  ): Promise<YdocRecordUpdateResult | undefined> {
    // An edit on a document whose lineage changed waits for no engine answer:
    // it cannot enter the winning lineage.
    if (this.generation.refusal) throw this.generation.refusal;
    let admitted = pendingEdit;
    if (admitted === undefined) {
      const idempotencyKey =
        options?.idempotencyKey ?? `${this.sessionId}:${this.nextLocalUpdateSeq++}`;
      try {
        // A seed waits alone, before the session is handed out, in a list of
        // its own under the same bound.
        const list = seedUpdate ? new YdocPendingEdits() : this.pendingEdits;
        admitted = list.admit(update, { ...options, idempotencyKey });
      } catch (error) {
        this.restoreAcknowledgedDocument();
        throw error;
      }
      if (seedUpdate) this.seeds.add(admitted);
    }
    const edit = admitted;
    const generation = this.generation;
    this.taken.set(edit, generation);
    const operation = this.recordChain.then(async () => {
      this.assertRecordable();
      if (generation.refusal) throw generation.refusal;
      if (edit.outcome?.kind === "refused") throw edit.outcome.error;
      try {
        return await this.requestRecordUpdateInOrder(edit);
      } catch (refusal) {
        // Recovery cannot repair a definite refusal of this original input,
        // nor return it to a lineage that has already changed.
        if (isYdocUpdateAdmissionRefusal(refusal) || isLineageChange(refusal)) throw refusal;
        try {
          return await this.recoverCanonicalState(edit, generation);
        } catch (recoveryFailure) {
          // Recovery resent under the caller's key and the engine found the
          // key already used. That answer outranks whatever sent us here.
          if (isYdocUpdateAdmissionRefusal(recoveryFailure)) {
            throw recoveryFailure;
          }
          if (
            recoveryFailure instanceof YdocAdapterError &&
            (recoveryFailure.code === "lineage-changed" ||
              recoveryFailure.code === "acknowledged-state-missing")
          ) {
            throw recoveryFailure;
          }
          // The desktop rebind boundary classifies the thrown value itself.
          // Do not hide a daemon restart inside the diagnostic cause wrapper:
          // either reconnect-class failure is sufficient to require a fresh
          // workspace/session binding.
          if (isDaemonReconnectError(recoveryFailure)) throw recoveryFailure;
          if (isDaemonReconnectError(refusal)) throw refusal;
          // Same reason as the reconnect passthrough above, for the other
          // class a caller must be able to recognize: the classifier reads
          // the thrown value, and a transient refusal buried in a diagnostic
          // wrapper reads as terminal. Recovery met the same busy engine the
          // write did; report that, not a story about recovery.
          if (
            isEngineStoreBusyRefusal(recoveryFailure) &&
            this.pendingEdits.dropIfUnrecorded(edit)
          ) {
            this.restoreAcknowledgedDocument();
            throw new YdocUpdateNotRecordedError();
          }
          if (isTransientEngineRefusal(recoveryFailure)) throw recoveryFailure;
          if (isTransientEngineRefusal(refusal)) throw refusal;
          const refusalMessage = refusal instanceof Error ? refusal.message : String(refusal);
          const recoveryMessage =
            recoveryFailure instanceof Error ? recoveryFailure.message : String(recoveryFailure);
          throw new Error(
            `Y.Doc update recovery failed: ${recoveryMessage}. Original record refusal: ${refusalMessage}.`,
            { cause: refusal },
          );
        }
      }
    });
    return this.trackRecordOperation(operation);
  }

  /**
   * The policy every operation queued on the record chain answers to: what a
   * failure means for the SESSION, and how the chain survives it.
   *
   * Quarantine is for a session whose canonical state is no longer knowable —
   * a partially applied update, a response that went missing. A busy engine
   * refused the write cleanly and changed nothing, and recovery has already
   * pulled this doc back to durable state, so the session is exactly as good
   * as it was. Killing it for a condition that clears in milliseconds would
   * turn a pause into a dead document.
   *
   * A lineage change is not uncertainty either: the engine holds the winning
   * lineage, and this document's edits cannot enter it. The session hands
   * over to the winner instead.
   *
   * The chain is then neutralized either way, so one refusal cannot reject
   * every operation queued behind it, and the rejection is claimed once here
   * so a caller that ignores it does not trip an unhandled rejection.
   */
  private trackRecordOperation<T>(operation: Promise<T>): Promise<T> {
    const guarded = operation.then(
      (value) => {
        if (!this.closed && this.staleError === null && this.quarantinedError === null) {
          this.notifyListeners(this.durableLocalChangeListeners, undefined);
        }
        return value;
      },
      (error: unknown) => {
        // Transient refusals leave the originals queued for another attempt.
        if (
          !isTransientEngineRefusal(error) &&
          !isYdocUpdateAdmissionRefusal(error) &&
          !isLineageChange(error)
        )
          this.quarantine(error);
        this.surfaceSessionError(error);
        throw error;
      },
    );
    this.recordChain = guarded.then(
      () => undefined,
      () => undefined,
    );
    void guarded.catch((error: unknown) => {
      // The handover resync waits for the record chain, so it starts only
      // once this operation has settled, never from inside it.
      if (isLineageChange(error) && this.generation.refusal !== undefined && !this.closed) {
        void this.resync().catch((cause: unknown) => this.surfaceSessionError(cause));
      }
    });
    return guarded;
  }

  // Unacknowledged records have the same lifetime as the in-memory content.
  get missingLocalState(): boolean {
    return !this.ownEdits().next().done;
  }

  // The pending edits this session took under its current generation, in
  // admission order.
  private *ownEdits(): Generator<YdocPendingEdit> {
    for (const edit of this.pendingEdits) {
      if (this.taken.get(edit) === this.generation) yield edit;
    }
  }

  resendMissingState(): Promise<void> {
    if (!this.missingLocalState) return Promise.resolve();
    const originals = [...this.ownEdits()];
    const operation = this.recordChain.then(async () => {
      this.assertRecordable();
      const edits = originals.filter(
        (edit) => edit.outcome === undefined && this.taken.get(edit) === this.generation,
      );
      if (edits.length === 0) return;
      await this.mergeRecoveryState(this.generation);
      for (const edit of edits) await this.requestRecordUpdate(edit);
    });
    return this.trackRecordOperation(operation);
  }

  private async requestRecordUpdate(edit: YdocPendingEdit): Promise<YdocRecordUpdateResult> {
    const generation = this.taken.get(edit) ?? this.generation;
    if (generation.refusal) throw generation.refusal;
    // A refusal another session met has already left the document.
    if (edit.outcome?.kind === "refused") throw edit.outcome.error;
    const params: YdocRecordUpdateParams = {
      sessionId: this.sessionId,
      updateBase64: bytesToBase64(edit.update),
      expectedLineageClaimId: this.lineageClaimId,
      ...(edit.actorOriginId ? { actorOriginId: edit.actorOriginId } : {}),
      ...(edit.attribution ? { attribution: structuredClone(edit.attribution) } : {}),
      ...(edit.trustedAutomationDraft ? { trustedAutomationDraft: true } : {}),
      ...(this.seeds.has(edit) ? { seed: true } : {}),
    };
    let result: YdocRecordUpdateResult;
    try {
      result = decodeYdocResult(
        YDOC_METHOD.recordUpdate,
        await this.adapter.request(this.workspace, YDOC_METHOD.recordUpdate, params, {
          idempotencyKey: edit.idempotencyKey,
        }),
      );
    } catch (error) {
      if (!isEngineStoreBusyRefusal(error)) edit.mayHaveRecorded = true;
      // A recovery base was never in the document, so its refusal leaves the
      // document as it is.
      if (isYdocUpdateAdmissionRefusal(error) && edit.outcome === undefined && this.taken.has(edit))
        this.refuseEdit(edit, error);
      throw error;
    }
    // Only an answer within this document's lineage acknowledges the edit.
    if (generation.refusal) throw generation.refusal;
    if (!this.continuesLineage(result))
      throw this.refuseGeneration(generation, LINEAGE_CHANGED_WHILE_RECORDING);
    Y.applyUpdate(this.acknowledgedDoc, edit.update);
    this.pendingEdits.settle(edit, {
      kind: "acknowledged",
      lane: "ownerDraft" in result ? "owner-outbox" : "journal",
    });
    if ("ownerDraft" in result && this.ownerDraft) {
      // A resync reading now may answer with the queue as it was before this edit.
      if (this.resyncPending !== null) this.resyncAgain = true;
      this.ownerDraft = {
        ...this.ownerDraft,
        outboxId: result.ownerDraft.outboxId,
        pendingBytes: result.ownerDraft.pendingBytes,
        state: result.ownerDraft.state,
      };
    }
    return result;
  }

  /**
   * Store an image's bytes before the Sketch names it. It takes its turn with
   * the edits, because the first of those can be what claims the lineage.
   */
  putSceneAsset(file: SceneAssetFile): Promise<PutSceneAssetResult> {
    const operation = this.recordChain.then(async () => {
      this.assertRecordable();
      return decodeYdocResult(
        YDOC_METHOD.putSceneAsset,
        await this.adapter.request(this.workspace, YDOC_METHOD.putSceneAsset, {
          sessionId: this.sessionId,
          expectedLineageClaimId: this.lineageClaimId,
          id: file.id,
          mimeType: file.mimeType,
          created: file.created,
          contentBase64: bytesToBase64(file.bytes),
          reservedBytes: file.reservedBytes,
        }),
      );
    });
    this.recordChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private refuseEdit(edit: YdocPendingEdit, error: unknown): void {
    // Dependents leave with it, and its observer hears before the replacement.
    this.pendingEdits.settle(edit, { kind: "refused", error });
    this.restoreAcknowledgedDocument();
  }

  private restoreAcknowledgedDocument(): void {
    const replacement = new Y.Doc();
    declareDohcRootSchema(replacement, this.contentKind);
    Y.applyUpdate(replacement, Y.encodeStateAsUpdate(this.acknowledgedDoc));
    for (const edit of this.ownEdits()) Y.applyUpdate(replacement, edit.update);
    const refusedDoc = this.deactivate();
    this.activate(replacement);
    this.initialUpdate = Y.encodeStateAsUpdate(replacement);
    for (const listener of this.lineageReplacementListeners) {
      try {
        listener(replacement, []);
      } catch (error) {
        this.surfaceSessionError(error);
      }
    }
    refusedDoc.destroy();
  }

  private async mergeRecoveryState(generation: DocumentGeneration): Promise<void> {
    if (generation.refusal) throw generation.refusal;
    const durableState = await this.requestResyncState();
    if (generation.refusal) throw generation.refusal;
    if (!this.continuesLineage(durableState)) {
      throw this.refuseGeneration(generation, LINEAGE_CHANGED_WHILE_RECORDING);
    }
    const durableVector = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(durableState.update));
    const acknowledgedVector = Y.decodeStateVector(Y.encodeStateVector(this.acknowledgedDoc));
    if (
      [...acknowledgedVector].some(([client, clock]) => (durableVector.get(client) ?? 0) < clock)
    ) {
      await this.requestRecoveryBase(Y.encodeStateAsUpdate(this.acknowledgedDoc));
    }
    this.installState(durableState.update, this.pairableHead(durableState.headSha256));
  }

  private async recoverCanonicalState(
    edit: YdocPendingEdit,
    generation: DocumentGeneration,
  ): Promise<YdocRecordUpdateResult> {
    await this.mergeRecoveryState(generation);
    return this.requestRecordUpdateInOrder(edit);
  }

  /**
   * Send the edits a transient refusal left unsent before this one. An edit
   * can build on them, and an owner's engine refuses for good an edit whose
   * neighbour it lacks.
   */
  private async requestRecordUpdateInOrder(edit: YdocPendingEdit): Promise<YdocRecordUpdateResult> {
    for (const earlier of [...this.ownEdits()]) {
      if (earlier === edit) break;
      if (earlier.outcome !== undefined) continue;
      try {
        await this.requestRecordUpdate(earlier);
      } catch (error) {
        // A refusal for good retires only the edits that build on that one.
        if (!isYdocUpdateAdmissionRefusal(error)) throw error;
      }
    }
    return this.requestRecordUpdate(edit);
  }

  /**
   * Refuse every record of a document whose lineage changed, before any of
   * them reaches the engine, and hold the session stale until the resync
   * hands it to the winning lineage.
   */
  private refuseGeneration(generation: DocumentGeneration, message: string): YdocAdapterError {
    generation.refusal ??= new YdocAdapterError("lineage-changed", message);
    if (generation === this.generation) this.staleError ??= generation.refusal;
    return generation.refusal;
  }

  async adoptCollectionRecord(options?: {
    beforeEviction: true;
  }): Promise<"settled" | "ownerPending" | "declined"> {
    this.assertRecordable();
    await this.recordChain;
    await this.resyncIfNeeded();
    const raw = await this.adapter.request(this.workspace, YDOC_METHOD.adoptCollectionRecord, {
      sessionId: this.sessionId,
    });
    const result = decodeYdocResult(YDOC_METHOD.adoptCollectionRecord, raw);
    // Engine maintenance arrives through the same remote-state route as peer edits.
    if (!options?.beforeEviction) await this.resync();
    return result.status;
  }

  async settle(options?: {
    summary?: string;
    allowLossySourceSha256?: string;
  }): Promise<YdocSettleResult> {
    this.assertRecordable();
    await this.recordChain;
    // A resync request that landed while the journal drained is waited out,
    // not reported as a failed save: the settle must not write text this
    // editor has not shown yet, and the resync shows it.
    await this.resyncIfNeeded();
    this.assertOpen();
    if (this.ownerDraft) {
      await this.resendMissingState();
      throw new YdocOwnerDraftPendingError(this.ownerDraft);
    }
    const params: YdocSettleParams = {
      sessionId: this.sessionId,
      ...(options?.summary ? { summary: options.summary } : {}),
      ...(options?.allowLossySourceSha256
        ? { allowLossySourceSha256: options.allowLossySourceSha256 }
        : {}),
    };
    let raw: Response["result"];
    const installsAtStart = this.installs;
    let installs = installsAtStart;
    let witness = sourceWitness(this.doc);
    let answered = false;
    this.settling += 1;
    try {
      try {
        raw = await this.adapter.request(this.workspace, YDOC_METHOD.settle, params);
      } catch (error) {
        // Remote edits were drained under this session's lease: this doc is
        // behind the durable lineage. Resync (which returns the full drained
        // state) and settle exactly once more — the daemon refuses rather
        // than materializing content this editor never saw.
        //
        // One retry, never a loop: a second refusal means peers are still
        // outrunning this session, and that wants a backoff rather than a tight
        // retry. It reaches the caller unchanged, and the caller's ladder owns
        // it — as TRANSIENT, which only the typed discriminator says, because
        // the wire code alone reads terminal.
        if (isYdocRemoteUpdatesPendingRefusal(error)) {
          await this.resync();
          installs = this.installs;
          witness = sourceWitness(this.doc);
          try {
            raw = await this.adapter.request(this.workspace, YDOC_METHOD.settle, params);
          } catch (retryError) {
            if (options?.allowLossySourceSha256 && isMarkdownWriteHeldRefusal(retryError))
              this.requestSettlement();
            throw retryError;
          }
        } else {
          if (options?.allowLossySourceSha256 && isMarkdownWriteHeldRefusal(error))
            this.requestSettlement();
          throw error;
        }
      }
      answered = true;
    } finally {
      this.settling -= 1;
      // A failed settle sends no head, so state installed while it ran needs
      // its own paired read.
      if (!answered && this.installs !== installsAtStart && !this.closed)
        this.requestPairedResync();
    }
    const result = decodeYdocResult(YDOC_METHOD.settle, raw);
    this.lastSettledSha = result.sha256;
    if (this.closed) return result;
    if (this.installs !== installs || this.resyncPending !== null) {
      // State that arrived while this settle ran may be older or newer than
      // its head, so neither pairs with it. A resync reads both again, and
      // confirms this settle if the file still holds what it wrote.
      this.settled = { sha256: result.sha256, witness };
      this.requestPairedResync();
    } else {
      this.settled = null;
      this.headSha256 = result.sha256;
      this.deliver(EMPTY_UPDATE, { sha256: result.sha256, committed: true });
    }
    return result;
  }

  isSelfMaterializedSha(sha256: string): boolean {
    return this.lastSettledSha === sha256;
  }

  /**
   * Updates the engine delivered, in order. A resync's update carries the
   * head read with it, and a settle's head arrives as an empty update.
   */
  onRemoteUpdate(handler: (update: Uint8Array, head?: YdocDeliveredHead) => void): () => void {
    this.remoteUpdateListeners.add(handler);
    return () => this.remoteUpdateListeners.delete(handler);
  }

  onDurableLocalChange(handler: () => void): () => void {
    this.durableLocalChangeListeners.add(handler);
    return () => this.durableLocalChangeListeners.delete(handler);
  }

  onSettlementWanted(handler: () => void): () => void {
    this.settlementWantedListeners.add(handler);
    return () => this.settlementWantedListeners.delete(handler);
  }

  requestSettlement(): void {
    if (!this.closed) this.notifyListeners(this.settlementWantedListeners, undefined);
  }

  onOwnerDraftChanged(handler: () => void): () => void {
    this.ownerDraftChangedListeners.add(handler);
    return () => this.ownerDraftChangedListeners.delete(handler);
  }

  onRemoteApplyError(handler: (error: RemoteYdocApplyError) => void): () => void {
    this.remoteApplyErrorListeners.add(handler);
    return () => this.remoteApplyErrorListeners.delete(handler);
  }

  onResyncNeeded(handler: (error: YdocResyncNeededError) => void): () => void {
    this.resyncNeededListeners.add(handler);
    return () => this.resyncNeededListeners.delete(handler);
  }

  onLineageReplaced(
    handler: (doc: Y.Doc, recoveredPaths: string[], head?: YdocDeliveredHead) => void,
  ): () => void {
    this.lineageReplacementListeners.add(handler);
    return () => this.lineageReplacementListeners.delete(handler);
  }

  onSessionError(handler: (error: unknown) => void): () => void {
    this.sessionErrorListeners.add(handler);
    return () => this.sessionErrorListeners.delete(handler);
  }

  currentStateUpdate(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  receiveRemoteUpdate(update: Uint8Array): void {
    if (this.closed) return;
    if (this.staleError !== null) {
      // The engine emitted an update we cannot order against the in-flight
      // resync state. Dropping it silently would leave the doc permanently
      // behind (the reset baseline hides the gap) — remember it happened so
      // the current resync pass runs once more when it lands.
      this.resyncAgain = true;
      return;
    }
    const witness = sourceWitness(this.doc);
    try {
      Y.applyUpdate(this.doc, update, ENGINE_DELIVERED_ORIGIN);
      Y.applyUpdate(this.acknowledgedDoc, update);
      if (!sameWitness(sourceWitness(this.doc), witness)) {
        // A new source came without its head. Pairing it with the old head
        // would make a lossy note look editable.
        this.installs += 1;
        this.headSha256 = undefined;
        this.requestPairedResync();
      }
    } catch (cause) {
      const error = new RemoteYdocApplyError({
        attemptedUpdate: update,
        postAttemptStateUpdate: Y.encodeStateAsUpdate(this.doc),
        cause,
      });
      this.notifyListeners(this.remoteApplyErrorListeners, error);
    }
  }

  markStale(error: YdocResyncNeededError): void {
    if (this.closed) return;
    if (this.staleError !== null) {
      // A gap/generation event observed while already stale is still an
      // event whose update this doc missed — the in-flight resync must run
      // one more pass rather than resetting the baseline past it. With no
      // resync in flight, the last one failed, and this request retries it.
      this.requestPairedResync();
      return;
    }
    this.staleError = error;
    this.notifyListeners(this.resyncNeededListeners, error);
    void this.resync().catch((cause: unknown) => this.surfaceSessionError(cause));
  }

  async resyncIfNeeded(): Promise<void> {
    if (this.staleError !== null) await this.resync();
  }

  resync(): Promise<Uint8Array> {
    if (this.resyncPending) return this.resyncPending;
    this.resyncPending = this.readResyncState();
    return this.resyncPending;
  }

  /**
   * Runs `leave` between this document's edits, given the edits the engine
   * has not acknowledged. Once the engine no longer edits this document live,
   * no edit made on it reaches the engine, and the engine's state replaces
   * it, as on a lineage change: its edits can build on collaborators' edits
   * that the file never took.
   */
  async leaveLiveEditing<T>(leave: (unsent: Uint8Array) => Promise<T>): Promise<T> {
    const operation = this.recordChain.then(async () => {
      this.assertRecordable();
      let left: T;
      try {
        left = await leave(
          Y.encodeStateAsUpdate(this.activeDoc, Y.encodeStateVector(this.acknowledgedDoc)),
        );
      } catch (error) {
        // Live editing can end before an answer that fails.
        await this.requestResyncState();
        if (this.ownerDraft === undefined)
          this.refuseGeneration(this.generation, LIVE_EDITING_LEFT);
        throw error;
      }
      this.refuseGeneration(this.generation, LIVE_EDITING_LEFT);
      return left;
    });
    this.recordChain = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await operation;
    } finally {
      if (this.generation.refusal !== undefined)
        void this.resync().catch((cause: unknown) => this.surfaceSessionError(cause));
    }
  }

  // Reads state and head again, once more if a resync is already reading.
  private requestPairedResync(): void {
    if (this.resyncPending !== null) this.resyncAgain = true;
    else void this.resync().catch((cause: unknown) => this.surfaceSessionError(cause));
  }

  // A resync's head pairs with its state only if nothing passed that state:
  // no update waits for another pass, and no settle runs.
  private pairableHead(headSha256: string | null): string | null | undefined {
    return this.resyncAgain || this.settling > 0 ? undefined : headSha256;
  }

  // Installs durable state and the head read with it as one delivery. State
  // without a pairable head installs with the head unknown, which the
  // delivery says even when the state changes nothing.
  private installState(update: Uint8Array, headSha256: string | null | undefined): void {
    Y.applyUpdate(this.acknowledgedDoc, update);
    this.installs += 1;
    this.headSha256 = headSha256;
    let head: YdocDeliveredHead = {};
    if (headSha256 !== undefined) {
      head = this.confirmsSettle(headSha256)
        ? { sha256: headSha256, committed: true }
        : { sha256: headSha256 };
      this.settled = null;
    }
    this.pairedHead = head;
    try {
      Y.applyUpdate(this.doc, update, ENGINE_DELIVERED_ORIGIN);
    } finally {
      if (this.pairedHead === head) {
        this.pairedHead = null;
        this.deliver(EMPTY_UPDATE, head);
      }
    }
  }

  // Whether the file still holds what a held-back settle wrote, with the
  // source it wrote over or none, once the engine clears that source.
  private confirmsSettle(headSha256: string | null): boolean {
    const settled = this.settled;
    if (settled === null || headSha256 !== settled.sha256) return false;
    const witness = sourceWitness(this.acknowledgedDoc);
    return sameWitness(witness, settled.witness) || witness.every((value) => value === undefined);
  }

  private deliver(update: Uint8Array, head?: YdocDeliveredHead): void {
    for (const listener of this.remoteUpdateListeners) {
      try {
        listener(update, head);
      } catch (error) {
        this.surfaceSessionError(error);
      }
    }
  }

  private async readResyncState(): Promise<Uint8Array> {
    try {
      while (true) {
        await this.recordChain.catch(() => undefined);
        if (this.closed) {
          throw new YdocAdapterError("session-closed", "The Y.Doc adapter session is closed.");
        }
        const result = await this.requestResyncState();
        if (this.closed)
          throw new YdocAdapterError("session-closed", "The Y.Doc adapter session is closed.");
        const update = result.update;
        const head = this.pairableHead(result.headSha256);
        // A refused generation is replaced even if this read shows its claim:
        // its records never reach the engine again.
        if (this.generation.refusal !== undefined || !this.continuesLineage(result)) {
          const refusal = this.refuseGeneration(
            this.generation,
            "The document lineage changed. The earlier edits cannot enter this lineage.",
          );
          const voided = [...this.ownEdits()];
          this.generation = {};
          if (this.ownsPendingEdits) this.pendingEdits.discard(voided, refusal);
          // The new lineage replaces the acknowledged baseline as well.
          this.acknowledgedDoc.destroy();
          this.acknowledgedDoc = new Y.Doc();
          declareDohcRootSchema(this.acknowledgedDoc, this.contentKind);
          Y.applyUpdate(this.acknowledgedDoc, update);
          const replacement = new Y.Doc();
          declareDohcRootSchema(replacement, this.contentKind);
          Y.applyUpdate(replacement, update, ENGINE_DELIVERED_ORIGIN);
          this.retiredDocs.add(this.deactivate());
          this.activate(replacement);
          this.lineageClaimId = result.lineageClaimId;
          this.lineageOriginatedHere = result.lineageOriginatedHere;
          this.initialUpdate = update;
          this.activeArtifactAssets = result.artifactAssets;
          this.installs += 1;
          this.headSha256 = head;
          this.settled = null;
          for (const listener of this.lineageReplacementListeners) {
            listener(
              replacement,
              result.recoveredPaths,
              head === undefined ? undefined : { sha256: head },
            );
          }
        } else {
          this.installState(update, head);
          // Images added since the open, here or on another device.
          this.activeArtifactAssets = result.artifactAssets;
        }
        // The event baseline is preserved across resync: transport event seqs
        // stay monotone within a session generation, and clearing the position
        // would let the first post-resync gap pass undetected (the next event
        // would be accepted as a fresh baseline). Positions recorded during the
        // stale window keep the continuity; a genuine gap after this resync
        // marks stale again and converges through one more pass.
        if (this.resyncAgain) {
          // An update arrived after the engine produced this resync state but
          // before it was applied here; its content is durable engine-side, so
          // one more pass folds it in. The stale guard stays SET across the
          // next pass: clearing it first would open an await-window where
          // local edits journal against a baseline the second pass immediately
          // advances past.
          this.resyncAgain = false;
          continue;
        }
        this.staleError = null;
        if (this.ownerDraft) this.notifyListeners(this.ownerDraftChangedListeners, undefined);
        return update;
      }
    } finally {
      // Release the coalesced read before observers' queued invalidations run.
      this.resyncPending = null;
    }
  }

  /**
   * Whether durable state read back from the engine continues this session's
   * lineage. The engine claims an unclaimed lineage in the transaction of a
   * record, so a record whose response was lost leaves this session unclaimed
   * while the engine holds the claim it made from this very history. The
   * session takes that claim and keeps its document. Any other change of
   * claim is a different lineage.
   */
  private continuesLineage(durable: {
    lineageClaimId: string | null;
    lineageOriginatedHere: boolean;
  }): boolean {
    if (durable.lineageClaimId === this.lineageClaimId) return true;
    if (
      this.lineageClaimId !== null ||
      durable.lineageClaimId === null ||
      !durable.lineageOriginatedHere
    ) {
      return false;
    }
    this.lineageClaimId = durable.lineageClaimId;
    this.lineageOriginatedHere = true;
    return true;
  }

  private async requestResyncState(): Promise<{
    update: Uint8Array;
    headSha256: string | null;
    lineageClaimId: string | null;
    lineageOriginatedHere: boolean;
    recoveredPaths: string[];
    artifactAssets: readonly ArtifactAssetDescriptor[];
  }> {
    const delivery = await this.adapter.requestWithBlob(this.workspace, YDOC_METHOD.resync, {
      sessionId: this.sessionId,
    });
    const result = decodeYdocResult(YDOC_METHOD.resync, delivery.result);
    if (this.closed)
      throw new YdocAdapterError("session-closed", "The Y.Doc adapter session is closed.");
    this.ownerDraft = result.ownerDraft;
    return {
      update: delivery.bytes,
      headSha256: result.headSha256,
      lineageClaimId: result.lineageClaimId,
      lineageOriginatedHere: result.lineageOriginatedHere,
      recoveredPaths: result.recoveredPaths,
      artifactAssets: result.artifactAssets,
    };
  }

  async close(options?: { settle?: boolean; summary?: string }): Promise<void> {
    if (this.closed) return;
    await this.recordChain.catch(() => undefined);
    const params: YdocCloseParams = {
      sessionId: this.sessionId,
      ...(options?.settle !== undefined ? { settle: options.settle } : {}),
      ...(options?.summary ? { summary: options.summary } : {}),
    };
    try {
      decodeYdocResult(
        YDOC_METHOD.close,
        await this.adapter.request(this.workspace, YDOC_METHOD.close, params),
      );
    } catch (error) {
      if (!isYdocSessionNotFoundRefusal(error)) throw error;
    }
    this.closed = true;
    this.durableLocalChangeListeners.clear();
    this.settlementWantedListeners.clear();
    this.acknowledgedDoc.destroy();
    this.ownerDraftChangedListeners.clear();
    this.deactivate();
    for (const retired of this.retiredDocs) retired.destroy();
    this.retiredDocs.clear();
    this.adapter.releaseSession(this.sessionId);
  }

  // End the session without settling and without pruning. The daemon drops
  // the session and its lease; the durable lineage keeps every update this
  // document journaled, so the next open resurrects them.
  async evict(): Promise<void> {
    if (this.closed) return;
    await this.recordChain.catch(() => undefined);
    const params: YdocEvictParams = { sessionId: this.sessionId };
    try {
      decodeYdocResult(
        YDOC_METHOD.evict,
        await this.adapter.request(this.workspace, YDOC_METHOD.evict, params),
      );
    } catch (error) {
      if (!isYdocSessionNotFoundRefusal(error)) throw error;
    }
    this.closed = true;
    this.durableLocalChangeListeners.clear();
    this.settlementWantedListeners.clear();
    this.acknowledgedDoc.destroy();
    this.ownerDraftChangedListeners.clear();
    this.deactivate();
    for (const retired of this.retiredDocs) retired.destroy();
    this.retiredDocs.clear();
    this.adapter.releaseSession(this.sessionId);
  }

  private readonly handleDocUpdate = (
    update: Uint8Array,
    origin: unknown,
    _doc: Y.Doc,
    transaction: Y.Transaction,
  ): void => {
    try {
      if (this.closed) return;
      if (origin === ENGINE_DELIVERED_ORIGIN) {
        const head = this.pairedHead ?? undefined;
        this.pairedHead = null;
        this.deliver(update, head);
        return;
      }
      if (origin !== LOCAL_EDITOR_ORIGIN) return;

      const capture = this.activeLocalRecordCapture;
      const verdict = this.utf16.verdict(transaction);
      if (verdict.illFormed || (verdict.newReplacement && !capture?.seedUpdate))
        throw new IllFormedUtf16EditError();
      if (capture?.originalUpdate !== undefined) return;
      const operation = this.enqueueRecordUpdate(
        update,
        capture?.options,
        capture?.seedUpdate ?? false,
        capture?.pendingEdit,
      );
      if (capture !== null) capture.operation = operation;
    } catch (error) {
      if (origin === LOCAL_EDITOR_ORIGIN) {
        const rejection =
          error instanceof Error ? error : new Error("Unknown local Y.Doc observer failure.");
        if (this.activeLocalRecordCapture !== null) {
          this.activeLocalRecordCapture.rejection = rejection;
        }
        if (!isYdocUpdateAdmissionRefusal(rejection) && !isLineageChange(rejection))
          this.quarantine(rejection);
        this.surfaceSessionError(rejection);
      } else {
        this.surfaceSessionError(error);
      }
    }
  };

  private runLocalMutation(
    mutation: () => void,
    options?: ApplyLocalUpdateOptions,
    seedUpdate = false,
    originalUpdate?: Uint8Array,
  ): Promise<YdocRecordUpdateResult | undefined> {
    this.assertRecordable();
    const { pendingEdit, ...recordOptions } = options ?? {};
    const capture: LocalRecordCapture = {
      options: options === undefined ? undefined : structuredClone(recordOptions),
      pendingEdit,
      originalUpdate,
      seedUpdate,
    };
    this.activeLocalRecordCapture = capture;
    try {
      mutation();
    } finally {
      this.activeLocalRecordCapture = null;
    }
    if (capture.rejection !== undefined) throw capture.rejection;
    return originalUpdate === undefined
      ? (capture.operation ?? Promise.resolve(undefined))
      : this.enqueueRecordUpdate(originalUpdate, capture.options, seedUpdate, pendingEdit);
  }

  private quarantine(cause: unknown): void {
    this.quarantinedError ??= new YdocSessionQuarantinedError(cause);
  }

  private notifyListeners<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
    for (const listener of listeners) {
      try {
        listener(value);
      } catch (error) {
        this.surfaceSessionError(error);
      }
    }
  }

  private surfaceSessionError(error: unknown): void {
    for (const listener of this.sessionErrorListeners) {
      try {
        listener(error);
      } catch {
        // Error channels are terminal observer boundaries; listener failures
        // must never escape into Yjs transaction cleanup.
      }
    }
  }

  private assertOpen(): void {
    this.assertRecordable();
    if (this.staleError !== null) throw this.staleError;
  }

  // A pending resync does not stop a session from journaling. The engine
  // appends a local update only to the lineage its expected claim names, and
  // an owner's edit only to its draft's binding, so the resync merges both
  // sides. A keystroke refused here would instead tear the session down and
  // rebuild it, and each of the room's rows asks the owner's editor to resync.
  private assertRecordable(): void {
    if (this.closed) {
      throw new YdocAdapterError("session-closed", "The Y.Doc adapter session is closed.");
    }
    if (this.quarantinedError !== null) throw this.quarantinedError;
  }
}

export class YdocLiveAdapter {
  private readonly sessions = new Map<string, YdocAdapterSession>();
  private readonly unsubscribeEvents: () => void;
  private readonly requester: WorkspaceDaemonRequester;
  private readonly eventPositions = new Map<string, { seq: number; sessionGeneration: number }>();

  constructor(transport: EngineTransport) {
    this.requester = new WorkspaceDaemonRequester(transport);
    this.unsubscribeEvents = transport.onEvent((event) => this.receiveEvent(event));
  }

  async openSession(input: OpenYdocAdapterSessionInput): Promise<YdocAdapterSession> {
    const params: YdocOpenParams = {
      ...(input.allowLossySourceSha256
        ? { allowLossySourceSha256: input.allowLossySourceSha256 }
        : {}),
      versionId: input.versionId,
      path: input.path,
      ...(input.expectedObjectId ? { expectedObjectId: input.expectedObjectId } : {}),
      ...(input.contentKind ? { contentKind: input.contentKind } : {}),
      ...(input.contentKind === "scene"
        ? { seedFromArtifact: input.seedAbsentLineage !== false }
        : {}),
      ...(input.largeSeed ? { seedLimitBytes: input.largeSeed.maxBytes } : {}),
      ...(input.buildExactRichdocSeed ? { requireExactSeed: true } : {}),
    };
    const startedAtMs = performance.now();
    let delivery: Awaited<ReturnType<YdocLiveAdapter["requestWithBlob"]>>;
    try {
      delivery = await this.requestWithBlob(input.workspace, YDOC_METHOD.open, params, {
        deadlineMs: YDOC_OPEN_DEADLINE_MS,
      });
    } catch (error) {
      if (!isYdocOpenDeadlineFailure(error)) throw error;
      throw new YdocOpenTimedOutError(
        input.path,
        Math.round(performance.now() - startedAtMs),
        error instanceof DaemonRefusalError ? error.cause : error,
      );
    }
    const result = decodeYdocResult(YDOC_METHOD.open, delivery.result);
    const session = new YdocAdapterSession(this, input.workspace, result.sessionId, {
      objectId: result.objectId,
      path: result.path,
      contentKind: result.contentKind,
      initialUpdate: delivery.bytes,
      ownerDraft: result.ownerDraft,
      artifactAssets: result.artifactAssets,
      lineageClaimId: result.lineageClaimId,
      lineageOriginatedHere: result.lineageOriginatedHere,
      ...(input.pendingEdits ? { pendingEdits: input.pendingEdits } : {}),
    });
    this.sessions.set(result.sessionId, session);
    session.head = result.head;
    session.headSha256 = result.headSha256;
    session.lineage = result.lineage;
    session.unsettled = result.unsettled;
    session.keptEditsPath = result.keptEditsPath ?? null;
    session.newNoteSchemaVersion = result.seedSchemaVersion ?? 1;
    // `lineage` (durable CRDT state) is not `head` (a snapshot in this
    // version). An ordinary first open of a captured file is lineage-absent
    // and head-present, and that is exactly the seed case below.
    const lineageAbsent = result.lineage === "absent";
    if (
      lineageAbsent &&
      input.seedAbsentLineage !== false &&
      (typeof result.seedContent === "string" || result.seedBlobSha256 !== undefined)
    ) {
      try {
        if (result.contentKind === "scene") {
          throw new YdocAdapterError(
            "response-mismatch",
            "The engine returned text seed content for a scene. The engine must seed scenes in the initial Y.Doc update.",
          );
        }
        const seedContent =
          result.seedContent ?? (await this.readSeedBlob(input, result.seedBlobSha256 ?? ""));
        if (!isWellFormedUtf16(seedContent)) {
          throw new IllFormedUtf16EditError();
        }
        let update: Uint8Array;
        if (result.contentKind === "plaintext") {
          const seedDoc = createPlaintextSeedDoc(seedContent, seedClientOf(result, false));
          try {
            update = Y.encodeStateAsUpdate(seedDoc);
          } finally {
            seedDoc.destroy();
          }
        } else {
          const clients = {
            seedClientId: result.seedClientId,
            reshapedSeedClientId: result.reshapedSeedClientId,
          };
          update = input.buildExactRichdocSeed
            ? await input.buildExactRichdocSeed(seedContent, clients)
            : await resolveDefaultRichdocSeed(seedContent, clients);
        }
        await session.applySeedUpdate(update);
        session.initialUpdate = Y.encodeStateAsUpdate(session.doc);
      } catch (error) {
        // A failed seed must not leak the registered session (and with it
        // the daemon lease). settle:false is refused precisely when the
        // seed committed before the failure surfaced (dirty lineage — e.g.
        // a request timeout on an applied update): fall back to a settling
        // close so the committed seed becomes the artifact and the daemon
        // entry actually releases instead of wedging until workspace close.
        this.releaseSession(result.sessionId);
        try {
          await this.request(input.workspace, YDOC_METHOD.close, {
            sessionId: result.sessionId,
            settle: false,
          });
        } catch {
          if (input.buildExactRichdocSeed) await session.evict().catch(() => undefined);
          else
            await this.request(input.workspace, YDOC_METHOD.close, {
              sessionId: result.sessionId,
              settle: true,
            }).catch(() => undefined);
        }
        if (error instanceof NoteDoesNotFitError)
          throw new YdocAdapterError("note-does-not-fit", error.message);
        throw error;
      }
    }
    return session;
  }

  // A seed past the in-band cap, read by the digest the open named. The bytes
  // must hash to that digest, so the seed is exactly the head the engine
  // derived the seed client from.
  private async readSeedBlob(input: OpenYdocAdapterSessionInput, sha256: string): Promise<string> {
    if (input.largeSeed === undefined || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new YdocAdapterError(
        "response-mismatch",
        "The engine returned a seed blob this open did not ask for.",
      );
    }
    const delivery = await this.requester.requestWithBlob(
      VERSIONED_METHOD.textReadBlob,
      { workspaceId: input.largeSeed.workspaceId, sha256 },
      (raw) => decodeVersionedResult(VERSIONED_METHOD.textReadBlob, raw).bytesBase64 === null,
      // The open holds its lease while this read runs, so it gets the open's
      // own bound.
      { workspace: input.workspace, deadlineMs: YDOC_OPEN_DEADLINE_MS },
    );
    const read = decodeVersionedResult(VERSIONED_METHOD.textReadBlob, delivery.result);
    const bytes =
      read.bytesBase64 !== null
        ? new Uint8Array(Buffer.from(read.bytesBase64, "base64"))
        : delivery.blob?.bytes;
    if (
      bytes === undefined ||
      bytes.byteLength > input.largeSeed.maxBytes ||
      createHash("sha256").update(bytes).digest("hex") !== sha256
    ) {
      throw new YdocAdapterError(
        "response-mismatch",
        "The seed blob does not match the digest the engine named.",
      );
    }
    // ignoreBOM keeps a leading U+FEFF, which the digest covers.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  async request(
    workspace: WorkspaceHandle,
    method: string,
    params: Request["params"],
    options?: { idempotencyKey?: string; deadlineMs?: number },
  ): Promise<Response["result"]> {
    return this.requester.request(method, params, {
      workspace,
      ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    });
  }

  async requestWithBlob(
    workspace: WorkspaceHandle,
    method: typeof YDOC_METHOD.open | typeof YDOC_METHOD.resync,
    params: Request["params"],
    options?: { deadlineMs?: number },
  ): Promise<{ result: Response["result"]; bytes: Uint8Array }> {
    const delivery = await this.requester.requestWithBlob(method, params, () => true, {
      workspace,
      ...(options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    });
    if (delivery.blob === null) {
      throw new YdocAdapterError(
        "missing-response-blob",
        `${method} completed without its mandatory raw state blob.`,
      );
    }
    return {
      result: delivery.result,
      bytes: delivery.blob.bytes,
    };
  }

  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.eventPositions.delete(sessionId);
  }

  dispose(): void {
    this.unsubscribeEvents();
  }

  private receiveEvent(event: Event): void {
    try {
      if (event.name !== YDOC_EVENT.remoteUpdate) return;
      const payload = decodeYdocRemoteUpdatePayload(event.payload);
      const session = this.sessions.get(payload.sessionId);
      if (session === undefined) return;
      if ("settlementWanted" in payload) {
        session.requestSettlement();
        return;
      }
      if ("resyncRequired" in payload) {
        session.markStale(new YdocResyncNeededError({ reason: "native-state-changed", event }));
        return;
      }
      const previous = this.eventPositions.get(payload.sessionId);
      this.eventPositions.set(payload.sessionId, {
        seq: event.seq,
        sessionGeneration: event.sessionGeneration,
      });
      if (previous !== undefined && event.sessionGeneration !== previous.sessionGeneration) {
        session.markStale(
          new YdocResyncNeededError({
            reason: "session-generation-changed",
            event,
          }),
        );
        return;
      }
      if (previous !== undefined && event.seq !== previous.seq + 1) {
        session.markStale(
          new YdocResyncNeededError({
            reason: "event-sequence-gap",
            event,
          }),
        );
        return;
      }
      session.receiveRemoteUpdate(base64ToBytes(payload.updateBase64));
    } catch (cause) {
      this.markAllSessionsStale(
        new YdocResyncNeededError({
          reason: "event-decode-failed",
          event,
          cause,
        }),
      );
    }
  }

  private markAllSessionsStale(error: YdocResyncNeededError): void {
    for (const session of this.sessions.values()) session.markStale(error);
  }
}
