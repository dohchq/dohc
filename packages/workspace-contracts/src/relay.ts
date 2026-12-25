import { z } from "zod";
export interface SyncRelayConnection {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

export interface RelayMaterializedPath {
  // The version that was active when the relay applied this change. Retries
  // keep this binding even if the user enters another version before the
  // caller materializes the path.
  versionId: string;
  path: string;
  operation: "write" | "delete";
  contentKind: "text" | "binary" | "secret";
  // What a page does with a file this computer may not hold, as the engine
  // decided. "setAside": the disk can't use its name, or this computer's rules
  // leave it out, so the page leaves the disk alone. "arriving": it was set
  // aside and fits now, and a failure to write it must not stop the page.
  // "stored": its name looks like one Windows makes for a longer name, but the
  // disk has a file under exactly that name.
  placement?: "setAside" | "arriving" | "stored";
}

// Files History has that are missing from this computer's folder: the disk
// can't use their names, this computer's rules leave them out, or they fit now
// and wait for the next sync. `paths` names the first few.
export interface SetAsideFiles {
  reason: "name" | "rules" | "waiting";
  count: number;
  paths: string[];
}

// Called once for each relay pull page. The pull commits that page's cursor
// only after this resolves, so a failed or interrupted disk projection makes
// the relay offer the same page again on the next pass.
export type MaterializeRelayPullPage = (paths: readonly RelayMaterializedPath[]) => Promise<void>;

// Apply, project, reconcile, and commit one fetched batch on the capture chain.
export type RunRelayPullBatch = <T>(
  apply: (materializePage: MaterializeRelayPullPage) => Promise<T>,
) => Promise<T>;

export interface SharingDeclined {
  objectId: string;
  versionId: string;
  lineagePruned: boolean;
  headBlobSha256: string | null;
  path: string;
  constraint: string;
  limitBytes: number;
  observedBytes: number;
}

export interface PullWorkspaceFromRelayResult {
  fetched: number;
  applied: number;
  skipped: number;
  conflictsOpened: number;
  // A page was fetched again after its first try failed. Changes that try
  // applied count as skipped, so `applied` can be 0 though some arrived.
  refetched: boolean;
  sharingDeclined: SharingDeclined[];
  fastForwardedPaths: RelayMaterializedPath[];
  // The last cursor durably committed by this pull. Every page has already
  // passed through MaterializeRelayPullPage before the pull returns.
  nextCursor: number;
}

export interface OwnerAdmissionPending {
  workspaceId: string;
  originId: string;
  originSeq: number;
  versionId: string;
  objectId: string;
  path: string;
  historyHeld?: { limitBytes: number };
}

export interface PushWorkspaceToRelayResult {
  hasMore: boolean;
  ownerAdmissionPending: OwnerAdmissionPending[];
  pushed: number;
  originsPushed: string[];
  // Every decline that stands when the push ends, not only the ones it found.
  sharingDeclined: SharingDeclined[];
  // One file is still on its way, so this push says nothing else. The next goes on.
  fileSending?: true;
}

export interface CommitRelayCursorResult {
  sharingDeclined: SharingDeclined[];
}

export class RelayUnauthorizedError extends Error {
  constructor(message = "Relay authorization failed.") {
    super(message);
    this.name = "RelayUnauthorizedError";
  }
}

export class RelayIdentityMissingError extends Error {
  constructor() {
    super("This workspace has no sync identity.");
    this.name = "RelayIdentityMissingError";
  }
}

export class RelayClaimRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayClaimRefusedError";
  }
}

export class RelayWorkspaceUnavailableError extends Error {
  /** The server said it doesn't have the workspace, rather than this computer's engine closing it. */
  readonly answered: boolean;

  constructor(message = "Relay workspace is unavailable.", options?: { answered: boolean }) {
    super(message);
    this.name = "RelayWorkspaceUnavailableError";
    this.answered = options?.answered ?? true;
  }
}

// The engine could not reach the relay at all: no connection, a timeout, or a
// dropped transfer. Distinct from RelayWorkspaceUnavailableError, which the
// relay itself answered.
export class RelayUnreachableError extends Error {
  constructor(message = "dohc could not reach the server.") {
    super(message);
    this.name = "RelayUnreachableError";
  }
}

export class RelayConflictError extends Error {
  constructor(message = "Relay rejected the operation batch.") {
    super(message);
    this.name = "RelayConflictError";
  }
}

// The relay log for this origin disagrees with the local journal (the relay
// is ahead of local reality, or holds the same origin seq with different
// content). That means the local engine.db was restored/cloned from an older
// snapshot — pushing must fail closed rather than silently drop local ops.
// Recovering via an origin reset is follow-up work.
export class RelayOriginDivergedError extends Error {
  constructor(message = "Relay log for this origin diverged from the local journal.") {
    super(message);
    this.name = "RelayOriginDivergedError";
  }
}

export class RelayKeyEnvelopeMissingError extends Error {
  constructor(message = "Relay is missing the workspace key envelope.") {
    super(message);
    this.name = "RelayKeyEnvelopeMissingError";
  }
}

// Which side must update when the relay does not serve the relay API version
// this build speaks. "app" means the relay needs a newer dohc; "server" means
// the relay is older than this dohc.
export type RelayApiUpdate = "app" | "server";

export const RELAY_API_VERSION_CAUSE: Readonly<Record<RelayApiUpdate, string>> = {
  app: "This server needs a newer version of dohc.",
  server: "This server runs an older version of dohc.",
};

export class RelayApiVersionError extends Error {
  constructor(readonly update: RelayApiUpdate) {
    super(
      `${RELAY_API_VERSION_CAUSE[update]} ${
        update === "app"
          ? "Update dohc, then try again."
          : "Ask the person who runs it to update it."
      }`,
    );
    this.name = "RelayApiVersionError";
  }
}

export interface RecoverRelayOriginResult {
  // The diverged origin id the relay is authoritative for; it is retired
  // locally (never pushed again) but its ops stay as shared history.
  oldOriginId: string;
  // The fresh origin id this machine adopts for all future local writes.
  newOriginId: string;
  // How many leading local ops the relay also holds byte-identically — the
  // shared history prefix, kept as-is.
  sharedPrefixLength: number;
  // Genuinely-unpushed / divergent local ops re-journaled under the fresh
  // origin so they push cleanly and surface as conflicts where they clash —
  // never silently dropped.
  preservedOps: number;
}

export interface ProbeRelayWorkspaceResult {
  hasContent: boolean;
}

export interface RelayWorkspaceIdentity {
  replicationEpoch: string;
  streamIdentity: string;
}

export interface RelayWorkspaceBootstrapResult {
  hasContent: boolean;
  identity: RelayWorkspaceIdentity | null;
}

const MAX_RELAY_IDENTITY_BYTES = 512;
const RELAY_IDENTITY_CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

function relayIdentityValue(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    RELAY_IDENTITY_CONTROL_CHARS.test(value) ||
    new TextEncoder().encode(value).byteLength > MAX_RELAY_IDENTITY_BYTES
  ) {
    return null;
  }
  return value;
}

export function decodeRelayWorkspaceBootstrap(value: unknown): RelayWorkspaceBootstrapResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Relay bootstrap response is invalid.");
  }
  const result = value as Record<string, unknown>;
  if (result.ok !== true || typeof result.hasContent !== "boolean") {
    throw new Error("Relay bootstrap response is invalid.");
  }
  if (result.replicationEpoch === null && result.streamIdentity === null) {
    return { hasContent: result.hasContent, identity: null };
  }
  const replicationEpoch = relayIdentityValue(result.replicationEpoch);
  const streamIdentity = relayIdentityValue(result.streamIdentity);
  if (replicationEpoch === null || streamIdentity === null) {
    throw new Error("Relay bootstrap response is invalid.");
  }
  return {
    hasContent: result.hasContent,
    identity: { replicationEpoch, streamIdentity },
  };
}

export class SharedChannelReadOnlyError extends Error {
  constructor(message = "You can only read this.") {
    super(message);
    this.name = "SharedChannelReadOnlyError";
  }
}

// The file sibling of the class above. A file share at `view`
// carries the chat about its files to read, and refuses to add to it — in
// main before any durable row, and again at the relay, which answers the
// same `share_read_only` code a read-only channel gets.
export class SharedFileReadOnlyError extends Error {
  constructor(message = "This shared file is read-only for you.") {
    super(message);
    this.name = "SharedFileReadOnlyError";
  }
}

export interface PullSharedChannelResult {
  fetched: number;
  applied: number;
  skipped: number;
  nextCursor: number;
}

// Where a post a push named stands once it returns: the relay took it, may
// hold it after an answer that never came, or it was withheld, refused or is
// still to send.
export const SHARED_POST_STATES = ["sent", "unanswered", "withheld", "refused", "unsent"] as const;
export type SharedPostState = (typeof SHARED_POST_STATES)[number];

export interface PushSharedChannelResult {
  pushed: number;
  // Each post the push was asked about that the engine has, and where it stands.
  posts?: { messageId: string; state: SharedPostState }[];
}

// How a push of a received canvas's Room treats this person's unsent posts.
// `send` (a post or Try again) sends every one it can. `unlessPostsWait` (a
// reaction or an answer) sends nothing while an earlier post in the Room is
// unsent or waits for the relay's answer. `setAsideOnly` (a write the Room
// refused) never sends, and sets the posts aside when the Room doesn't take
// them.
export type RoomPushMode = "send" | "unlessPostsWait" | "setAsideOnly";

// A Room push that failed, with where each post it was asked about stands.
export class SharedChannelPushError extends Error {
  readonly posts: NonNullable<PushSharedChannelResult["posts"]>;

  constructor(posts: NonNullable<PushSharedChannelResult["posts"]>, options: { cause: unknown }) {
    super(
      options.cause instanceof Error ? options.cause.message : "The Room push failed.",
      options,
    );
    this.name = "SharedChannelPushError";
    this.posts = posts;
  }
}

export class ShareUnavailableError extends Error {
  constructor(message = "This share was ended, or the code does not match your account.") {
    super(message);
    this.name = "ShareUnavailableError";
  }
}

// A refresh ended while a file too large for one is on its way. The download
// goes on, and a refresh within ten minutes takes it from there.
export class SharedFileArrivingError extends Error {
  constructor() {
    super("A large shared file is still downloading. It appears here once it has arrived.");
    this.name = "SharedFileArrivingError";
  }
}

// What a share view's identity call did.
//
// A share view replicates through its SHARE, not the owner relay lane, so it
// needs a sync identity of its own before it can journal a local write or
// push one back. The engine writes that row once; every later refresh answers
// "already-recorded".
//
// "not-required" is a `view` share, which may push nothing and so is given no
// identity — the absence is what keeps its local writes local.
type ShareViewEnrolment = "recorded" | "already-recorded" | "not-required";

export interface RecordShareViewIdentityResult {
  identity: ShareViewEnrolment;
}

export interface ShareViewChangedPath {
  path: string;
  operation: "write" | "delete";
  contentKind: "text" | "binary";
}

// One op the pull refused. A share-view pull skips an op it will not apply
// rather than failing the page — one op a diverging relay serves must not
// wedge the share — so this is how the skip stops being silent. `detail` is
// the engine's refusal message: it names the constraint, and for a version
// refusal its limit, unit and observed usage.
export interface ShareViewRefusal {
  originId: string;
  originSeq: number;
  opKind: string;
  code: string;
  detail: string;
}

// How many refusals one pull keeps in memory across its pages. The durable
// record is the truth (each page is handed to the caller's recorder before
// its cursor commits); this aggregate is for logging and the immediate
// result, and a hostile relay must not be able to grow it in proportion to
// its log.
export const MAX_REPORTED_REFUSALS = 20;

// The two signatures of a member's reach: `signature` changes whenever its
// levels do, `visibilitySignature` only when what it reaches, or where it
// reads History, does.
export interface ShareReachSignatures {
  signature: string;
  visibilitySignature: string;
}

export interface PullShareViewResult {
  fetched: number;
  applied: number;
  skipped: number;
  // Up to MAX_REPORTED_REFUSALS entries, in page order. `refusalCount` is the
  // true total.
  refusals: ShareViewRefusal[];
  refusalCount: number;
  changedPaths: ShareViewChangedPath[];
  nextCursor: number;
  // Set when the relay selected a page under another reach than the one the
  // pull carried. That page applied nothing: read the reach again, then pull on.
  reachChanged?: ShareReachSignatures;
  // Set when the reach's visibility changed, or a page marked a move across
  // its edge: the engine closed the copy for a rebuild, and from here on answers this root only for that rebuild.
  // `commitCursor` then does nothing.
  rebuildId?: string;
  // Persist the cursor only after the caller has materialized changedPaths
  // to disk — the same contract as pullWorkspaceFromRelay. A crash before
  // the commit re-fetches (and re-replays) the delta; replay is
  // content-compared so an already-applied op is a no-op.
  commitCursor: () => Promise<void>;
}

// A proposal is the set of changes a recipient offered in one
// submit. It exists only from submit — there is no draft state at the relay —
// and it leaves `open` exactly once.
export type ShareProposalState = "open" | "accepted" | "declined" | "withdrawn";

export type ShareProposalDecision = "accept" | "decline";

// What one submit offered. `proposalId` is null exactly when nothing was
// offered: a share below edit level, or a scan that found no change. It is
// not a failure — a failed submit throws.
export interface SubmitShareProposalResult {
  submitted: number;
  proposalId: string | null;
  // Files the scan dropped because an edit put them outside the shared paths.
  // The recipient is told; silence would mean pressing send and having some of
  // the work simply not go.
  skippedOutsideShare: number;
  // More changes are waiting than one submit carries, so the next submit
  // sends the rest. A flag, not a count: the scan stops at the bound and never
  // measures what is behind it.
  morePending: boolean;
}

// How one direct write to a Collection's own files ended (ADR 0013).
// `written`: the relay wrote these paths into the granter's workspace.
// `stale`: `stalePath` changed since this replica read it;
// `currentBlobSha256` is the granter's content, or null when the path is
// taken under another spelling. `refused`: the direct lane does not take this
// write, for `reason`. A stale or refused write is not sent again, and Send
// changes still offers it.
export type DirectWriteReport =
  | { paths: string[]; result: "written" }
  | {
      paths: string[];
      result: "stale";
      stalePath: string;
      currentBlobSha256: string | null;
      recoveredDraftPath: string | null;
    }
  | { paths: string[]; result: "refused"; reason: string };

// What one direct push wrote. Empty when nothing was eligible, or the share
// is below Edit. `morePending`: the scan stopped at its bound, so another
// push has more to read.
export interface PushDirectWritesResult {
  writes: DirectWriteReport[];
  morePending: boolean;
}

// What a direct push that stopped in transit left unsent: the planned writes
// the relay has not answered, as new pages and other Collection writes.
// `morePending`: the journal holds more than that plan read.
export interface DirectWritesWaiting {
  pages: number;
  collectionWrites: number;
  morePending: boolean;
}

// One net change to one file, as the GRANTER sees it. The `current*` fields
// are the granter's own state now, so the reviewer can see the change against
// what it will actually land on rather than against what the recipient had.
export interface ShareProposalOp {
  opIndex: number;
  // The granter's path for this file when the recipient started, or null for
  // a file the recipient created.
  basedOnPath: string | null;
  operation: "write" | "delete";
  // Where the change puts the file. Null for a delete.
  afterPath: string | null;
  afterBlobSha256: string | null;
  afterContentKind: "text" | "binary" | null;
  // How big the incoming side is, so a review row can describe a file before
  // anything fetches it. Null for a delete and for a size the relay did not
  // state.
  afterByteLength: number | null;
  // Where the granter holds this file NOW. Null when the granter no longer
  // has it.
  currentPath: string | null;
  // The granter moved on since the recipient's base — decided by the RELAY,
  // against the granter's own head in the version this share exposes.
  // Accepting still works, but it opens a conflict instead of
  // fast-forwarding.
  drifted: boolean;
}

// A proposal waiting on the granter, with every op expanded for review. This
// surface serves only what is still open, so there is no state to carry.
export interface ShareProposal {
  proposalId: string;
  shareId: string;
  // Who sent it, resolved by the relay from the server-derived user id on the
  // proposal row. Null when the relay cannot name them.
  proposedByEmail: string | null;
  createdAtMs: number;
  ops: ShareProposalOp[];
}

// A proposal as the granter's listing states it: who sent it, when, and how
// many files it carries. No op rows — a timer polls that listing, and the
// review draws files only once a granter opens one proposal.
export interface ShareProposalSummary {
  proposalId: string;
  shareId: string;
  proposedByEmail: string | null;
  createdAtMs: number;
  ops: number;
}

// A proposal as its own sender sees it: the states behind "sent", "accepted"
// and "declined". The recipient gets a count, not the granter's review view.
export interface SentShareProposal {
  proposalId: string;
  state: ShareProposalState;
  createdAtMs: number;
  settledAtMs: number | null;
  ops: number;
  openOps?: number;
  acceptedOps?: number;
}

// What a settle or a withdraw left behind. The state is read back rather than
// assumed: a decision that raced another one answers with the state that won.
export interface ShareProposalSettlement {
  proposalId: string;
  state: ShareProposalState;
  remainingOps?: number;
}
// A Notice sent to a person lives in that person's notice list on the relay,
// so it reaches every computer they sign in on. The relay derives who sent
// it, what kind of sender it shows, and the sender's name. `recipients` says
// who a kind may be sent to: "self" kinds describe the sender's own work,
// "readers" kinds may go to anyone who can read the notice's target path, and
// "relay" kinds only the relay writes.
export type NoticeSenderKind = "person" | "agent" | "automation";

export const NOTICE_KINDS = {
  mention: { senderKind: "person", recipients: "self" },
  "agent-run": { senderKind: "agent", recipients: "self" },
  "schedule-skipped": { senderKind: "automation", recipients: "self" },
  "automation-failed": { senderKind: "automation", recipients: "readers" },
  "automation-notify": { senderKind: "automation", recipients: "readers" },
  // Someone switched off an automation you last changed.
  "automation-switched-off": { senderKind: "person", recipients: "readers" },
  "automation-wake": { senderKind: "automation", recipients: "relay" },
  // A share reached you. The relay writes it from the granter when a named
  // grant becomes active for you.
  "share-received": { senderKind: "person", recipients: "relay" },
  // One of your personal agents signed in. The relay writes it from the
  // agent when a sign-in is redeemed.
  "personal-agent-signed-in": { senderKind: "agent", recipients: "relay" },
  // Someone mentioned you, or replied in a thread you wrote in. The relay
  // writes it from the message's author when the message arrives.
  "chat-message": { senderKind: "person", recipients: "relay" },
} as const satisfies Record<
  string,
  {
    senderKind: NoticeSenderKind;
    recipients: "self" | "readers" | "relay";
  }
>;

export type NoticeKind = keyof typeof NOTICE_KINDS;

// A self-hosted server posts its owner a notice for each run of theirs that
// failed there, for each run whose changes a shared file did not accept, and
// for each step it holds until they allow it. The ids start with these, so
// the owner's computers can act on them there.
export const SERVER_RUN_FAILED_NOTICE_PREFIX = "server-automation-failed:";
export const SERVER_UPDATE_REFUSED_NOTICE_PREFIX = "server-update-refused:";
export const SERVER_HOLD_NOTICE_PREFIX = "automation-held:";
// The server posts its owner one when it pauses an incoming webhook, such as
// one whose List is gone. Only Settings › Automations resumes it.
export const INCOMING_WEBHOOK_PAUSED_NOTICE_PREFIX = "incoming-webhook-paused:";
export type PostableNoticeKind = {
  [Kind in NoticeKind]: (typeof NOTICE_KINDS)[Kind]["recipients"] extends "relay" ? never : Kind;
}[NoticeKind];

// Lengths count code points, as a person counts characters.
export const NOTICE_TITLE_MAX_CHARS = 120;
export const NOTICE_BODY_MAX_CHARS = 500;
export const NOTICE_SENDER_LABEL_MAX_CHARS = 40;
// The target as JSON, in UTF-8 bytes.
const NOTICE_TARGET_MAX_BYTES = 2_048;
export const NOTICE_TARGET_FIELD_MAX_CHARS = 1_024;
export const NOTICE_POSTED_ID_MAX_CHARS = 256;
// The id the relay stores and serves. A notice from another person is
// stored as `from:<sender user id, percent-encoded>:<posted id>`, so no
// sender can take an id that another sender, or the recipient, will use.
export const NOTICE_ID_MAX_CHARS = 1_024;
export const NOTICE_FROM_PREFIX = "from:";
export const NOTICE_MARKS_PER_REQUEST = 100;
export const NOTICE_PAGE_MAX = 200;
// GET /sync/notices?wait=<ms> holds a caught-up read at most this long.
export const NOTICE_WAIT_MAX_MS = 25_000;
// GET /sync/notices?scope=phone. The phone's display scope, not an access
// boundary: any account session may read the whole list without it.
export const NOTICE_SCOPES = ["phone"] as const;
export type NoticeScope = (typeof NOTICE_SCOPES)[number];

// A person's notice list keeps at most this many rows. A new notice past it
// removes read and dismissed rows first, oldest first, then the oldest unread.
export const NOTICE_LIST_ROW_LIMIT = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
// How long a row stays after it arrives unread, after it is read, and after
// it is dismissed. A dismissed row stays as a tombstone so a computer that
// was away still learns of the dismissal.
export const NOTICE_UNREAD_RETENTION_MS = 180 * DAY_MS;
export const NOTICE_READ_RETENTION_MS = 90 * DAY_MS;
export const NOTICE_DISMISSED_RETENTION_MS = 30 * DAY_MS;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
// A body may carry tabs and line feeds, and no other control character.
const BODY_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

// A non-empty, trimmed line of at most `maxChars` code points with no
// control characters. Titles, ids, labels, and target fields are lines.
export function isNoticeLine(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !CONTROL_CHARS.test(value) &&
    [...value].length <= maxChars
  );
}

export function isNoticeBody(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !BODY_CONTROL_CHARS.test(value) &&
    [...value].length <= NOTICE_BODY_MAX_CHARS
  );
}

// What a notice points at. Every field is optional; a notice for someone
// other than its sender must name a path both of them can read.
export interface NoticeTarget {
  path?: string;
  record?: string;
  thread?: string;
  message?: string;
  share?: string;
  automation?: string;
  run?: string;
  recovery?: "automation-controls";
  settings?: "agents";
  // The personal agent (p-…) whose page opens in Settings › Agents. Only
  // with `settings: "agents"`.
  agent?: string;
}

export interface AutomationControlsTarget extends NoticeTarget {
  recovery: "automation-controls";
  automation: string;
  path: string;
}

export function isAutomationControlsTarget(
  target: NoticeTarget,
): target is AutomationControlsTarget {
  return (
    target.recovery === "automation-controls" &&
    typeof target.automation === "string" &&
    typeof target.path === "string" &&
    target.path.endsWith("/automations.yaml") &&
    target.path.length > "/automations.yaml".length
  );
}

const NOTICE_TARGET_FIELDS = [
  "path",
  "record",
  "thread",
  "message",
  "share",
  "automation",
  "run",
  "recovery",
  "settings",
  "agent",
] as const satisfies readonly (keyof NoticeTarget)[];

export function isNoticeTarget(value: unknown): value is NoticeTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const recovery = Object.getOwnPropertyDescriptor(value, "recovery")?.value as unknown;
  if (recovery !== undefined) {
    if (recovery !== "automation-controls" || !isAutomationControlsTarget(value as NoticeTarget))
      return false;
  }
  const settings = Object.getOwnPropertyDescriptor(value, "settings")?.value as unknown;
  if (settings !== undefined && settings !== "agents") return false;
  if (Object.hasOwn(value, "agent") && settings !== "agents") return false;
  return (
    Object.entries(value).every(
      ([field, fieldValue]) =>
        (NOTICE_TARGET_FIELDS as readonly string[]).includes(field) &&
        isNoticeLine(fieldValue, NOTICE_TARGET_FIELD_MAX_CHARS),
    ) && new TextEncoder().encode(JSON.stringify(value)).byteLength <= NOTICE_TARGET_MAX_BYTES
  );
}

/** How an agent's run ended, as the computer that ran it saved it. Only `finished` means the agent replied. */
const AGENT_RUN_OUTCOMES = [
  "finished",
  "no-reply",
  "timed-out",
  "failed",
  "not-started",
  "restarted",
  "quit",
  "stopped",
] as const;
export type AgentRunOutcome = (typeof AGENT_RUN_OUTCOMES)[number];

/** What an `agent-run` notice says of its run beside its words. `target.run` names the run. */
export interface AgentRunResult {
  outcome: AgentRunOutcome;
  /**
   * Who asked for the run: `owner` for a message the workspace's owner sent themselves, else `automation`. Absent when
   * the computer couldn't tell. The owner's own computer says so, and it grants nothing.
   */
  askedBy?: "owner" | "automation";
}

/** The result a value names, or null. A newer computer's outcome or asker this build doesn't know is no result, never an error. */
export function agentRunResult(value: unknown): AgentRunResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { outcome, askedBy } = value as Record<string, unknown>;
  const known = AGENT_RUN_OUTCOMES.find((each) => each === outcome);
  if (known === undefined) return null;
  if (askedBy === undefined) return { outcome: known };
  return askedBy === "owner" || askedBy === "automation" ? { outcome: known, askedBy } : null;
}

// How the sender reaches the notice's workspace: the owner names the
// workspace, and a person it was shared with names the share. The relay
// derives the workspace from a share and never serves a grantee the owner's
// workspace id.
export type NoticeReach =
  | { workspaceId: string; shareId?: undefined }
  | { shareId: string; workspaceId?: undefined };

// Who a notice goes to: a person by relay user id, or, for a post through a
// share, the owner of the shared workspace. A person the work was shared with
// does not know the owner's user id; the relay finds it from the share.
export type NoticeRecipient =
  | { recipientUserId: string; toWorkspaceOwner?: undefined }
  | { toWorkspaceOwner: true; recipientUserId?: undefined };

// POST /sync/notices. A second post of the same `noticeId` for the same
// recipient changes nothing, so two computers of one sender post one notice.
// Posting to yourself always works. A notice for another person needs a
// "readers" kind and a `target.path` both people can read, and only the
// workspace owner or a person the work was shared with by name can send one.
// `toWorkspaceOwner` needs a `shareId` reach.
export type PostNoticeRequest = NoticeReach &
  NoticeRecipient & {
    noticeId: string;
    kind: PostableNoticeKind;
    title: string;
    body: string;
    target: NoticeTarget;
    // Only an `agent-run` notice to yourself keeps it. An earlier relay ignores it.
    runResult?: AgentRunResult;
    // The computer that posted. It names where a notice started and grants
    // nothing: an action a notice offers, such as Try again on a failed
    // automation, must check that the notice's sender is the person acting,
    // never this value.
    originInstallId: string;
  };

export const AUTOMATION_WAKE_PREFIX = "automation-wake:";
export const SKIPPED_AGENT_WAKE = {
  kind: "automation-notify",
  title: "Skipped an agent request",
  body: "dohc couldn't verify who started this automation, so it skipped this request.",
} as const;

/** A checked personal step, with no executable or destination authority. */
export interface AutomationWake {
  automationId: string;
  name: string;
  depth: number;
  body: string;
}

export function isAutomationWake(value: unknown): value is AutomationWake {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const wake = value as Record<string, unknown>;
  return (
    isNoticeLine(wake.automationId, 1024) &&
    isNoticeLine(wake.name, 120) &&
    Number.isInteger(wake.depth) &&
    Number(wake.depth) >= 1 &&
    Number(wake.depth) <= 4 &&
    typeof wake.body === "string" &&
    new TextEncoder().encode(wake.body).byteLength <= 65_536 &&
    Object.keys(wake).every((key) => ["automationId", "name", "depth", "body"].includes(key))
  );
}

// One row of GET /sync/notices?cursor=<nextCursor>. `changeSeq` rises on every
// change to the row, including read and dismissed, and counts per person.
export interface RelayNotice {
  /** Only the relay creates wake payloads. The phone's scope never carries one. */
  wake?: AutomationWake;
  ownerStarted?: true;
  noticeId: string;
  changeSeq: number;
  // Exactly one of these is set. `workspaceId` is the workspace when the
  // recipient owns it or named it in its own post. `recipientShareId` is the
  // share through which the recipient reads the notice's target.
  workspaceId: string | null;
  recipientShareId: string | null;
  kind: NoticeKind;
  senderKind: NoticeSenderKind;
  senderUserId: string;
  senderLabel: string;
  title: string;
  body: string;
  // Null once the recipient can no longer read what the notice pointed at.
  target: NoticeTarget | null;
  /** An `agent-run` notice's result, from a computer that sends one, while the notice has its target. */
  runResult?: AgentRunResult;
  originInstallId: string;
  createdAtMs: number;
  readAtMs: number | null;
  dismissedAtMs: number | null;
  // When the relay lets the row go. Each mark starts the row's retention
  // again, so a computer keeps its copy until this time and no longer.
  expiresAtMs: number;
  // The relay removed the row to make room in the list. Drop it; its body
  // and target are gone.
  removed: boolean;
}

// With `scope=phone`, a page leaves out rows in owned workspaces whose owner
// turned off "Show on phone", rows whose target is a secret or ignored file or
// a thread on one, and every row whose kind's words the relay can't confirm:
// an automation's rows without their Collection's path, a mention or agent run
// naming no place, an automation wake, and any kind it doesn't know. A
// removed row carries no title, body, sender name, or target. When a row read
// through a share loses its target, as when the recipient loses the share,
// the next page starts the list over with `replace`, and the whole list
// leaves that row out. The cursor still moves past what it left out, so a
// page can be empty with `hasMore`. With `wait`, a read whose cursor is
// caught up waits for the next change.
export interface RelayNoticePage {
  notices: RelayNotice[];
  // Opaque. Pass it back as `cursor` for the changes after this page; no
  // cursor asks for the whole list.
  nextCursor: string;
  hasMore: boolean;
  // The page starts the list over, because the cursor is older than the
  // relay keeps removed rows or came from another relay history, or, on the
  // phone's scope, a row read through a share lost its target. Drop every
  // cached row, keep your own waiting posts and marks, and take this page
  // and the pages after it as the whole list.
  replace: boolean;
  // Rises whenever the account's personal agents change: a sign-in, rename,
  // color, reach, or status change. A computer refetches its roster when it
  // differs from the one it holds.
  personalAgentsRevision: number;
}

// POST /sync/notices/marks. Marking a row again, or a row the relay no
// longer holds, changes nothing. `unread` clears a read mark and `restore`
// clears a dismissal; each keeps the other mark and starts the row's
// retention again. A dismissal's first-dismissal receipt outlives a restore,
// so dismissing again is never first. Only the owner's phone sends `unread`
// and `restore`, with `?scope=phone` and its account session.
export type NoticeMark = "read" | "dismissed" | "unread" | "restore";
export type ComputerNoticeMark = Extract<NoticeMark, "read" | "dismissed">;
// A phone's request body is exactly `{ marks: [{ noticeId, mark, key? }] }`, at
// most this many bytes. A computer's may add `installId` and, on a dismissal,
// `withdraw: true`. For a single wake dismissal with an installId,
// `receiptOnly: true` on the request checks a past win without claiming it.
export const NOTICE_MARKS_MAX_BODY_BYTES = 512 * 1024;
// A phone makes a key with each mark and sends that key with every try of the
// mark. The relay applies a key once for each account and notice: a mark sent
// again with a key it applied changes nothing, and answers as a success that
// names the key in `repeated`.
export const NOTICE_MARK_KEY_MAX_CHARS = 64;

// The answer to POST /sync/notices/marks. `dismissed` lists the notices this
// request dismissed first, so of all the computers that dismiss one notice,
// exactly one hears that it did, as Run now on a skipped schedule needs. A
// request may carry `installId`: the first dismissal names that computer,
// and a later request from it hears "first" again, after a lost answer or a
// crash. `repeated`, present only when not empty, lists the keys of the
// phone's marks the relay had applied before, which this request left as
// they were.
export interface NoticeMarksResponse {
  ok: true;
  dismissed: string[];
  repeated?: string[];
}

// The computer that runs a workspace's schedules and Group-message
// automations (ADR 0012). Request bodies are at most
// AUTOMATION_HOST_MAX_BODY_BYTES, and each owner's changes are rate limited. The relay records one host per workspace. Only the
// owner's computers read or change it, so a collaborator's computer never
// runs these automations. A computer runs them while the last state it read
// names it as `host.installId` and `host.handoverFrom` is null. While the
// server runs automations, it is the host a first claim records, and a
// computer the relay placed there itself hands over to it at its next
// check-in. A computer the owner chose stays.
//
// An install id names one computer's dohc install. It is the computer's own
// claim and grants nothing: every route acts only for the workspace owner.
export const AUTOMATION_INSTALL_ID_MAX_CHARS = 256;
// The computer's host name, as the owner's settings show it.
export const AUTOMATION_COMPUTER_LABEL_MAX_CHARS = 64;
// Past this, a new computer's check-in forgets the owner's computer seen
// longest ago, unless it is the host or handing over.
export const AUTOMATION_COMPUTERS_PER_WORKSPACE = 32;
// The install id that names the dohc server itself as a workspace's host.
// It is not a computer: the relay lists it only while the server runs
// automations, and refuses it in a computer's check-in, release, or press
// answer.
export const AUTOMATION_SERVER_INSTALL_ID = "server";
export const ScheduleHostComputer = z.object({
  installId: z.string().min(1).max(256),
  // "server" for the dohc server, listed first while it runs automations.
  kind: z.enum(["computer", "server"]),
  label: z.string().min(1).max(64),
  lastSeenMs: z.number().int().nonnegative(),
  thisComputer: z.boolean(),
});
export type ScheduleHostComputer = z.infer<typeof ScheduleHostComputer>;
export const ScheduleHostResult = z.discriminatedUnion("kind", [
  // A workspace that never synced runs its schedules on one computer: this
  // one, or the one named. `sameName` says it has this computer's name, so
  // it may be an earlier installation here. `waits` says this computer has
  // schedules or Group triggers that the other one runs.
  z.object({ kind: z.literal("this-computer") }),
  z.object({
    kind: z.literal("another-computer"),
    label: z.string().min(1).max(64),
    sameName: z.boolean(),
    waits: z.boolean(),
  }),
  // dohc cannot read which computer runs a workspace that never synced, so
  // none does until one takes over. `cause` is the error, for Copy.
  z.object({
    kind: z.literal("no-computer"),
    message: z.string().min(1).max(500),
    cause: z.string().min(1).max(2000).optional(),
  }),
  // A shared view never runs schedules.
  z.object({ kind: z.literal("none") }),
  // dohc cannot ask the relay; `message` says what to do.
  z.object({ kind: z.literal("note"), message: z.string().min(1).max(300) }),
  z.object({
    kind: z.literal("relay"),
    // Rises on every change; choose and take over name the one they read.
    generation: z.number().int().nonnegative(),
    hostInstallId: z.string().min(1).max(256).nullable(),
    // The computer that is handing over, while a handover waits.
    handoverFrom: z.string().min(1).max(256).nullable(),
    // Most recently seen first.
    computers: z.array(ScheduleHostComputer).max(64),
  }),
]);
export type ScheduleHostResult = z.infer<typeof ScheduleHostResult>;
// The most workspaces one server runs automations for. Past it, a workspace's
// host stays one of the owner's computers.
export const AUTOMATION_SERVER_MAX_WORKSPACES = 64;
// Why the relay refuses to make the server a workspace's host. The owner's
// settings show these words as they are.
export const AUTOMATION_SERVER_OFF = "This server does not run automations.";
export const AUTOMATION_SERVER_FULL =
  "This server is running automations for as many workspaces as it can. Choose one of your computers.";
export const AUTOMATION_HOST_MAX_BODY_BYTES = 16 * 1024;
// A release carries, as `groups`, what the next host needs so each Group
// message starts its automations exactly once across the handover: the
// Collection automations the computer handing over watched, and the ids of
// the Group messages it and earlier hosts already decided, at most 2,000 of
// them. The relay keeps it, as a JSON object it does not read, for the
// computer the release names, until the next release or take over.
// `groupsWatched` is the host generation at which the releasing computer
// last watched its Group subscriptions. When the relay recorded a release or
// take over after that, that computer ran nothing since, so its handover is
// stale: the relay carries a handover it holds on to the next computer, and
// after a take over, the next computer starts from now.
//
// A release also carries, as `reach`, the releasing computer's reach
// verdicts, so a step it stopped stays stopped on the next host until a
// current editor allows it (ADR 0012). It is a JSON object of at most
// AUTOMATION_HOST_REACH_MAX_BYTES, or null when that computer could not
// read its verdicts; the relay keeps it the way it keeps `groups`.
export const AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const AUTOMATION_HOST_REACH_MAX_BYTES = 1024 * 1024;

// GET /sync/<workspaceId>/automation-host/groups?generation=<generation>,
// for the current host's generation; another is refused with `conflict`.
// `generation` is the host generation the relay's last release or take over
// started, null for none. `groups` and `reach` are that release's Group
// handover and reach verdicts when it names the current host, and null
// after a take over or for another computer. `everShared` says whether the
// workspace was ever shared, so a host with no verdicts to take knows
// whether a step could have been stopped for someone.
export interface RelayAutomationGroupHandoverResponse {
  ok: true;
  generation: number | null;
  groups: Record<string, unknown> | null;
  reach: Record<string, unknown> | null;
  everShared: boolean;
}

export interface RelayAutomationHost {
  installId: string;
  // Rises on every change. A request that changes the host names the
  // generation it read, and a stale one is refused with `conflict`.
  generation: number;
  // The computer that ran these automations before the owner chose another.
  // It stops and releases them; the new host starts after it does.
  handoverFrom: string | null;
  // The latest time a computer that handed over reported when it stopped:
  // every due time at or before it ran on an earlier host. It stays through
  // later handovers and never goes back. Null until a first release. When the
  // server stopped running automations without a release, the relay records
  // its own clock at the next host's start: the server ran nothing after it.
  releasedThroughMs: number | null;
}

export interface RelayAutomationComputer {
  installId: string;
  // "server" for the dohc server itself, listed first while it runs
  // automations. Its `lastSeenMs` is the time of the answer.
  kind: "computer" | "server";
  label: string;
  lastSeenMs: number;
}

// GET /sync/<workspaceId>/automation-host, and the answer to every POST.
// `computers` lists the owner's computers, most recently seen first.
export interface RelayAutomationHostState {
  host: RelayAutomationHost | null;
  computers: RelayAutomationComputer[];
}

// A Button press from a shared view (ADR 0012). A recipient's computer cannot
// check an automation's reach, which needs the owner's list of who can edit,
// so the press runs on the automation host, as a Group message does. The
// relay records the press for the recipient's named Edit grant on the
// Collection's folder, and the host takes it as the verified user's press.
export const AUTOMATION_PRESS_MAX_BODY_BYTES = 4 * 1024;
export const AUTOMATION_PRESS_ID_MAX_CHARS = 128;
export const AUTOMATION_PRESS_ERROR_MAX_CHARS = 1000;
// A press the host has not run by then is dropped.
export const AUTOMATION_PRESS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const AUTOMATION_DEFINITION_HASH_PATTERN = /^[0-9a-f]{16}$/u;

export type AutomationPressState = "pending" | "accepted" | "settled";
// How a relayed press ended, as the host reported it. `busy` means the button
// was already running on the record for someone else, so nothing ran.
export type AutomationPressOutcome = "done" | "skipped" | "failed" | "ended" | "busy";

// The recipient's answer: the press as the relay holds it.
export interface RelayAutomationPressReceipt {
  pressId: string;
  state: AutomationPressState;
  outcome: AutomationPressOutcome | null;
  createdAtMs: number;
}

// One press waiting for the host. `hostPressId` is the relay's id, which the
// host passes to the engine as the press id, so no recipient's choice can
// collide with another press. `pressedBy` is the relay-verified user.
export interface RelayAutomationPress {
  hostPressId: string;
  definitionHash: string;
  // "accepted" once the host took it. The host presses an accepted press
  // again after a restart; its engine answers the same claim.
  state: "pending" | "accepted";
  automationId: string;
  // Where the recipient saw the Collection, which their grant edits. The
  // host runs the press only while the automation's Collection is there.
  collectionPath: string;
  recordId: string;
  pressedBy: string;
  createdAtMs: number;
  confirmed: string[];
}

/** Inspection names the authored id in automations.yaml. The host answers with its Collection-bound Button id. */
export interface RelayButtonTarget {
  automationId: string;
  collectionPath: string;
  definitionHash: string;
}
export type RelayButtonInspection =
  | {
      kind: "ready";
      automationId: string;
      definitionHash: string;
      irreversible: Array<{ name: string; label: string }>;
    }
  | { kind: "denied" | "unchecked"; reason: string };
export interface RelayButtonInspectionRequest extends RelayButtonTarget {
  inspectionId: string;
}
/** Identity and grants come from the relay's stored authority.
 * The recipient supplies the Button id. The owner's host resolves and checks it
 * against its own index and the relay-checked path. Inspection carries the
 * authored id; a press carries the Collection-bound id.
 */
export interface RelayButtonAuthority extends RelayButtonTarget {
  workspaceId: string;
  userId: string;
  grantId: string;
  grantGeneration: number;
  hostGeneration: number;
  principals: Array<{ grantId: string; userId: string; access: "view" | "comment" | "edit" }>;
  recordId?: string;
  confirmed: string[];
}

// GET /sync/<workspaceId>/automation-presses?installId=...&waitMs=...
// Only the running host gets presses it has not settled, oldest first; any
// other computer gets none. With `waitMs`, the relay holds the answer up to
// that long while no press waits to be accepted.
export interface RelayAutomationPressList {
  presses: RelayAutomationPress[];
  inspections: RelayButtonInspectionRequest[];
}
