import {
  decodeOrdinarySyncResult,
  type OrdinarySyncMethodResultMap,
} from "@dohc/workspace-engine-client/relay-wire";
import { runInKeyedLane } from "../keyedLane";
import { insecureLoopbackServersForTests } from "./cloudConfiguration";
import {
  RelayApiVersionError,
  RelayConflictError,
  RelayKeyEnvelopeMissingError,
  RelayOriginDivergedError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  RelayIdentityMissingError,
  RelayClaimRefusedError,
  SharedFileArrivingError,
  ShareUnavailableError,
  SharedChannelReadOnlyError,
  SharedFileReadOnlyError,
  type CommitRelayCursorResult,
  type RunRelayPullBatch,
  type ProbeRelayWorkspaceResult,
  type RelayWorkspaceIdentity,
  type PullSharedChannelResult,
  MAX_REPORTED_REFUSALS,
  type RecordShareViewIdentityResult,
  type PullShareViewResult,
  type ShareReachSignatures,
  type ShareViewRefusal,
  type SharingDeclined,
  type PullWorkspaceFromRelayResult,
  type PushSharedChannelResult,
  type RoomPushMode,
  SharedChannelPushError,
  SHARED_POST_STATES,
  type PushWorkspaceToRelayResult,
  type RecoverRelayOriginResult,
  type DirectWriteReport,
  type DirectWritesWaiting,
  type PushDirectWritesResult,
  type SubmitShareProposalResult,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";

import { engineGrantedSelector, type GrantedSelector } from "./shareViewRecords";
import type { ListedReach } from "@dohc/security-contract/listed-reach";
import {
  DaemonRefusalError,
  parseWireError,
  decodeKeyEnvelopeResult,
  decodeWorkspaceResult,
  KEY_ENVELOPE_METHOD,
  WORKSPACE_METHOD,
  WorkspaceDaemonRequester,
  type JsonValue,
  type KeyEnvelopeDownloadResult,
  type KeyEnvelopeUploadResult,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import type { EngineDaemonClient } from "@dohc/workspace-engine-client/daemon";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClientSource,
  type EngineWorkspace,
} from "@dohc/workspace-engine-client/daemon";

export class MixedRelayTransportError extends Error {
  readonly workspaceId: string;

  constructor(workspaceId: string, message: string) {
    super(`Relay transport for workspace ${workspaceId} is locked: ${message}`);
    this.name = "MixedRelayTransportError";
    this.workspaceId = workspaceId;
  }
}

// The server answered that it is busy: it had no room for the request, or
// for even one change's settlement proof. A later pass is all that is left.
export class RelayBusyError extends Error {
  constructor() {
    super("The server is busy.");
    this.name = "RelayBusyError";
  }
}

// The server refused more work at one of the account's limits. Retrying
// can't help until there is room.
export class RelayLimitReachedError extends Error {
  constructor() {
    super("The server refused this at a limit.");
    this.name = "RelayLimitReachedError";
  }
}

interface RelayOpenConfiguration {
  [key: string]: JsonValue | undefined;
  baseUrl: string;
  bearerToken: string;
  allowInsecureLoopbackForTests?: boolean;
}

/**
 * The relay configuration an engine request with no open workspace carries,
 * as the route guard gives `workspace.open`.
 */
export function relayOpenConfiguration(
  relay: Pick<SyncRelayConnection, "baseUrl" | "token">,
): RelayOpenConfiguration {
  return {
    baseUrl: normalizedRelayUrl(relay.baseUrl),
    bearerToken: relay.token,
    ...(allowInsecureLoopbackRelayForTests(relay.baseUrl)
      ? { allowInsecureLoopbackForTests: true }
      : {}),
  };
}

interface RelayRoute {
  readonly baseUrl: string;
  readonly locations: Map<string, RelayOpenConfiguration>;
}

function normalizedRelayUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}

const LOOPBACK_RELAY_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Single owner of the e2e escape hatch for the daemon's HTTPS-only relay
 * transport: true only when the explicit test env flag is "1" And the relay
 * URL is plain http to a loopback host. Everything else (flag unset, https,
 * non-loopback host, unparseable URL) keeps the secure default.
 */
export function allowInsecureLoopbackRelayForTests(
  relayBaseUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!insecureLoopbackServersForTests(env)) return false;
  let url: URL;
  try {
    url = new URL(relayBaseUrl);
  } catch {
    return false;
  }
  return url.protocol === "http:" && LOOPBACK_RELAY_HOSTNAMES.has(url.hostname);
}

/**
 * Process-lifetime authority for the relay origin used by a logical
 * workspace. A live route can refresh its bearer token, but it cannot change
 * origin. A legitimate relay change releases the route only after its daemon
 * workspace session has closed.
 */
export class RelayTransportRouteGuard {
  private readonly routes = new Map<string, RelayRoute>();

  bind(input: {
    workspaceId: string;
    rootPath: string;
    relay: Pick<SyncRelayConnection, "baseUrl" | "token">;
    allowInsecureLoopbackForTests?: boolean;
  }): void {
    const baseUrl = normalizedRelayUrl(input.relay.baseUrl);
    const existing = this.routes.get(input.workspaceId);
    if (existing && existing.baseUrl !== baseUrl) {
      throw new MixedRelayTransportError(
        input.workspaceId,
        "already belongs to a different relay origin",
      );
    }
    const route = existing ?? {
      baseUrl,
      locations: new Map<string, RelayOpenConfiguration>(),
    };
    if (!existing) this.routes.set(input.workspaceId, route);
    route.locations.set(input.rootPath, {
      baseUrl,
      bearerToken: input.relay.token,
      ...(input.allowInsecureLoopbackForTests ? { allowInsecureLoopbackForTests: true } : {}),
    });
  }

  isBound(workspaceId: string): boolean {
    return this.routes.has(workspaceId);
  }

  releaseWorkspace(workspaceId: string): void {
    this.routes.delete(workspaceId);
  }

  releaseLocation(workspaceId: string, rootPath: string): void {
    const route = this.routes.get(workspaceId);
    if (!route) return;
    route.locations.delete(rootPath);
    if (route.locations.size === 0) this.routes.delete(workspaceId);
  }

  workspaceIds(): string[] {
    return [...this.routes.keys()];
  }

  relayForOpen(workspaceId: string, rootPath: string): RelayOpenConfiguration | null {
    return this.routes.get(workspaceId)?.locations.get(rootPath) ?? null;
  }
}

class RelayConfiguredDaemonClient implements EngineDaemonClient {
  // Preserve the optional request and event capabilities used by workspace sessions.
  readonly onBlob?: EngineDaemonClient["onBlob"];
  readonly onEvent?: EngineDaemonClient["onEvent"];

  get helloAck(): EngineDaemonClient["helloAck"] {
    return this.client.helloAck;
  }

  constructor(
    private readonly client: EngineDaemonClient,
    private readonly routes: RelayTransportRouteGuard,
    private readonly hasNoOrdinarySync: (workspaceId: string) => boolean,
  ) {
    if (client.onBlob) this.onBlob = client.onBlob.bind(client);
    if (client.onEvent) this.onEvent = client.onEvent.bind(client);
  }

  async sendRequest(
    request: Request,
    signal?: AbortSignal,
    onProgress?: () => void,
    cancelSignal?: AbortSignal,
  ): Promise<Response> {
    if (request.method !== "workspace.open") {
      return await this.client.sendRequest(request, signal, onProgress, cancelSignal);
    }
    const params = resultRecord(request.params, "workspace.open params");
    const rootPath = stringField(params, "rootDir", "workspace.open params");
    const workspaceId = stringField(params, "workspaceId", "workspace.open params");
    const relay = this.routes.relayForOpen(workspaceId, rootPath);
    if (relay) {
      return await this.client.sendRequest(
        { ...request, params: { ...params, relay } },
        signal,
        onProgress,
        cancelSignal,
      );
    }
    // A full owner open of a workspace with no ordinary sync makes what an
    // unfinished pull applied local truth. Capture-free and read-only opens
    // are temporary, so they leave it for the owner's own open.
    const abandonOrdinaryPull =
      params.captureMode === undefined &&
      params.storeMode === undefined &&
      params.skipStartupMaintenance !== true &&
      this.hasNoOrdinarySync(workspaceId);
    return await this.client.sendRequest(
      {
        ...request,
        params: abandonOrdinaryPull ? { ...params, abandonOrdinaryPull } : params,
      },
      signal,
      onProgress,
      cancelSignal,
    );
  }

  close(): void {
    this.client.close();
  }
}

/**
 * Stable proxy identity per daemon generation. EngineWorkspaceSessions uses
 * client object identity to detect sidecar restarts, so wrapping on every read
 * would force a needless re-open for every operation.
 */
export class RelayConfiguredDaemonClientSource implements EngineDaemonClientSource {
  readonly onClientChanged?: EngineDaemonClientSource["onClientChanged"];
  private readonly wrappers = new WeakMap<EngineDaemonClient, RelayConfiguredDaemonClient>();

  /**
   * `hasNoOrdinarySync` answers from the workspace's saved sync setting, never
   * from a missing route: sign-out and a lost connection keep ordinary sync.
   */
  constructor(
    private readonly source: EngineDaemonClientSource,
    private readonly routes: RelayTransportRouteGuard,
    private readonly hasNoOrdinarySync: (workspaceId: string) => boolean = () => false,
  ) {
    if (source.onClientChanged) this.onClientChanged = source.onClientChanged.bind(source);
  }

  currentClient(): EngineDaemonClient {
    const client = this.source.currentClient();
    const existing = this.wrappers.get(client);
    if (existing) return existing;
    const wrapper = new RelayConfiguredDaemonClient(client, this.routes, this.hasNoOrdinarySync);
    this.wrappers.set(client, wrapper);
    return wrapper;
  }
}

function resultRecord(value: JsonValue, label: string): Record<string, JsonValue | undefined> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error(`Rust engine ${label} must be an object.`);
  }
  return value;
}

function stringField(
  value: Record<string, JsonValue | undefined>,
  key: string,
  label: string,
): string {
  const field = value[key];
  if (typeof field !== "string" || field.length === 0) {
    throw new Error(`Rust engine ${label}.${key} must be a string.`);
  }
  return field;
}

function numberField(
  value: Record<string, JsonValue | undefined>,
  key: string,
  label: string,
): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
    throw new Error(`Rust engine ${label}.${key} must be a non-negative integer.`);
  }
  return field;
}

// A field the engine states as a string OR as an explicit null, where null is
// a real answer and not an absence. Strict on both sides: an empty string, a
// missing key and any other type are all refused, because reading one of them
// as null invents an answer the engine did not give.
function nullableStringField(
  value: Record<string, JsonValue | undefined>,
  key: string,
  label: string,
): string | null {
  const field = value[key];
  if (field === null) return null;
  if (typeof field !== "string" || field.length === 0) {
    throw new Error(`Rust engine ${label}.${key} must be a string or null.`);
  }
  return field;
}

function directWriteReport(value: JsonValue, method: string): DirectWriteReport {
  const write = resultRecord(value, method);
  if (
    !Array.isArray(write.paths) ||
    write.paths.length === 0 ||
    !write.paths.every((path) => typeof path === "string")
  ) {
    throw new Error(`Rust engine ${method} returned a write with no paths.`);
  }
  const paths = write.paths as string[];
  switch (write.result) {
    case "written":
      return { paths, result: "written" };
    case "stale":
      return {
        paths,
        result: "stale",
        stalePath: stringField(write, "stalePath", method),
        recoveredDraftPath: nullableStringField(write, "recoveredDraftPath", method),
        currentBlobSha256: nullableStringField(write, "currentBlobSha256", method),
      };
    case "refused":
      // The relay's own sentence. It may be empty, and the desktop words the
      // refusal itself either way.
      if (typeof write.reason !== "string") {
        throw new Error(`Rust engine ${method}.reason must be a string.`);
      }
      return { paths, result: "refused", reason: write.reason };
    default:
      throw new Error(`Rust engine ${method} returned an unknown write result.`);
  }
}

function booleanField(
  value: Record<string, JsonValue | undefined>,
  key: string,
  label: string,
): boolean {
  const field = value[key];
  if (typeof field !== "boolean") {
    throw new Error(`Rust engine ${label}.${key} must be a boolean.`);
  }
  return field;
}

// The reach signatures a share view page names, or undefined for none.
function reachSignatures(
  value: JsonValue | undefined,
  label: string,
): ShareReachSignatures | undefined {
  if (value === undefined || value === null) return undefined;
  const record = resultRecord(value, `${label}.reachChanged`);
  return {
    signature: stringField(record, "signature", `${label}.reachChanged`),
    visibilitySignature: stringField(record, "visibilitySignature", `${label}.reachChanged`),
  };
}

function assertRelayPullProgress(
  label: string,
  previousCursor: number | null,
  nextCursor: number,
  hasMore: boolean,
): void {
  if (hasMore && previousCursor !== null && nextCursor <= previousCursor) {
    throw new Error(`Rust engine ${label} pagination made no progress.`);
  }
}

function changedPaths(
  value: JsonValue | undefined,
  label: string,
): Array<{ path: string; operation: "write" | "delete"; contentKind: "text" | "binary" }> {
  if (!Array.isArray(value)) {
    throw new Error(`Rust engine ${label}.changedPaths must be an array.`);
  }
  return value.map((entry, index) => {
    const record = resultRecord(entry, `${label}.changedPaths[${index}]`);
    const path = stringField(record, "path", `${label}.changedPaths[${index}]`);
    const operation = record.operation;
    const contentKind = record.contentKind;
    if (operation !== "write" && operation !== "delete") {
      throw new Error(`Rust engine ${label}.changedPaths[${index}].operation is invalid.`);
    }
    if (contentKind !== "text" && contentKind !== "binary") {
      throw new Error(`Rust engine ${label}.changedPaths[${index}].contentKind is invalid.`);
    }
    return { path, operation, contentKind };
  });
}

// The refusals a share-view page reports. Strict: a malformed entry throws
// rather than being dropped, because a dropped refusal is the silent skip this
// exists to end.
function shareViewRefusals(
  value: JsonValue | undefined,
  label: string,
): Array<{
  originId: string;
  originSeq: number;
  opKind: string;
  code: string;
  detail: string;
}> {
  if (!Array.isArray(value)) {
    throw new Error(`Rust engine ${label}.refusals must be an array.`);
  }
  return value.map((entry, index) => {
    const at = `${label}.refusals[${index}]`;
    const record = resultRecord(entry, at);
    return {
      originId: stringField(record, "originId", at),
      originSeq: numberField(record, "originSeq", at),
      opKind: stringField(record, "opKind", at),
      code: stringField(record, "code", at),
      detail: stringField(record, "detail", at),
    };
  });
}

function pendingCursor(
  value: JsonValue | undefined,
  label: string,
): Record<string, JsonValue | undefined> {
  const cursor = resultRecord(value ?? null, `${label}.pendingCursor`);
  stringField(cursor, "kind", `${label}.pendingCursor`);
  stringField(cursor, "token", `${label}.pendingCursor`);
  return cursor;
}

const SYNC_PASS_METHODS: ReadonlySet<string> = new Set([
  "sync.push",
  "sync.sendLargeFiles",
  "sync.fetchPull",
  "sync.applyPull",
  "sync.commitCursor",
  "sync.recoverOrigin",
]);

// Turning on sync also asks these. It waits out a server that is busy or out of
// reach, so it must tell those from a refusal.
const SETUP_METHODS: ReadonlySet<string> = new Set(["sync.claim", "keys.upload", "keys.download"]);

const MAX_PULL_REFETCHES = 5;

// The engine answers a share's page after 15 seconds while a large file is on
// its way, so a refresh waits 30 for it.
const MAX_SHARED_FILE_WAITS = 2;

// The engine takes a fetched page before it applies it, and an issued cursor
// before it saves it. When the session sends either request again, after a
// busy store or a missed deadline, its token is gone. The next fetch starts
// from the cursor that was saved, so it misses nothing.
function isSpentPullToken(error: unknown): boolean {
  return (
    error instanceof DaemonRefusalError &&
    error.wireCode === "INVALID_PARAMS" &&
    (error.message === "pull page token is stale or foreign" ||
      error.message === "invalid-pending-cursor")
  );
}

function translateRelayError(method: string, error: unknown): never {
  if (!(error instanceof DaemonRefusalError)) throw error;
  const uploading = method === "sync.push" || method === "sync.sendLargeFiles";
  const savedClaimRefusal = uploading && error.message === "relay-claim-refused";
  if (uploading && error.wireCode === "IDENTITY_REQUIRED" && !savedClaimRefusal) {
    throw new RelayIdentityMissingError();
  }
  if (method === "sync.claim" || savedClaimRefusal) {
    const refusals: Readonly<Record<string, string>> = {
      EPOCH_SUPERSEDED:
        "Sync stopped. The server has a newer copy of this workspace. Join that copy to continue.",
      IDENTITY_NOT_RECOGNIZED:
        "Sync stopped. The server does not recognize this workspace. Check your account and try again.",
      STREAM_IDENTITY_MISMATCH:
        "Sync stopped. This workspace does not match the server's copy. Join that copy to continue.",
      IDENTITY_REQUIRED: "Sync is not set up for this workspace. Try again.",
    };
    const refusal = refusals[error.wireCode];
    if (refusal) throw new RelayClaimRefusedError(refusal);
    if (
      error.wireCode === "WORKSPACE_UNAVAILABLE" &&
      (error.message === "relay-workspace-unavailable" || savedClaimRefusal)
    ) {
      throw new RelayClaimRefusedError(
        "Sync stopped. Another account already claimed this workspace. Sign in with that account and try again.",
      );
    }
  }
  if (error.wireCode === "AUTH_FAILED") throw new RelayUnauthorizedError();
  if (error.wireCode === "PROTOCOL_VERSION_UNSUPPORTED") {
    if (error.message === "relay-api-version-too-old") throw new RelayApiVersionError("app");
    if (error.message === "relay-api-version-too-new") throw new RelayApiVersionError("server");
  }
  if (error.wireCode === "SHARE_UNAVAILABLE") {
    throw new ShareUnavailableError();
  }
  if (
    (SYNC_PASS_METHODS.has(method) || SETUP_METHODS.has(method)) &&
    error.wireCode === "OVERLOADED" &&
    (error.message === "settlement-proof-budget" || error.message === "relay-server-busy")
  ) {
    throw new RelayBusyError();
  }
  if (SYNC_PASS_METHODS.has(method) && error.wireCode === "QUOTA_EXCEEDED")
    throw new RelayLimitReachedError();
  if (error.wireCode === "CONFLICT") throw new RelayConflictError();
  if (error.wireCode === "KEY_ENVELOPE_MISSING") {
    throw new RelayKeyEnvelopeMissingError();
  }
  if (error.wireCode === "WORKSPACE_UNAVAILABLE") {
    // An outage, never an ended share: only SHARE_UNAVAILABLE ends one, and
    // claim setup must tell an outage from a refused claim.
    if (
      (SYNC_PASS_METHODS.has(method) || SETUP_METHODS.has(method) || method.startsWith("share.")) &&
      error.message === "relay-unreachable"
    ) {
      throw new RelayUnreachableError();
    }
    throw new RelayWorkspaceUnavailableError(undefined, {
      answered: error.message === "relay-workspace-unavailable",
    });
  }
  if (
    (method === "sync.push" || method === "sync.fetchPull" || method === "sync.applyPull") &&
    error.wireCode === "INVALID_PARAMS" &&
    error.message === "relay-origin-diverged"
  ) {
    throw new RelayOriginDivergedError();
  }
  if (
    (method === "share.channel.push" || method === "share.view.pushChat") &&
    error.wireCode === "INVALID_PARAMS" &&
    error.message === "share-read-only"
  ) {
    throw new SharedChannelReadOnlyError();
  }
  // The same relay refusal, one noun over. The relay answers one code
  // for both — that is the anti-fingerprinting property — so the method, not
  // the code, decides which noun the reader sees. Proposal submission is a
  // file-share operation, so this reads as the file.
  if (
    (method === "share.proposal.submit" || method === "share.direct.push") &&
    error.wireCode === "INVALID_PARAMS" &&
    error.message === "share-read-only"
  ) {
    throw new SharedFileReadOnlyError();
  }
  throw error;
}

export type LargeFilesSent = OrdinarySyncMethodResultMap["sync.sendLargeFiles"];

export interface EngineRelayWorkspaceClient {
  push(): Promise<PushWorkspaceToRelayResult>;
  /** Upload files over 10 MB for a few seconds. Their changes go with the next push. */
  sendLargeFiles(): Promise<LargeFilesSent>;
  /** `filesArriving` runs between the stages of a download too long for one request. */
  pull(
    runBatch: RunRelayPullBatch,
    filesArriving?: () => Promise<void>,
  ): Promise<PullWorkspaceFromRelayResult>;
  commitCursor(cursor: Record<string, JsonValue | undefined>): Promise<CommitRelayCursorResult>;
  // Collections updates wait for a pull that has not committed its last page.
  collectionsWaiting(): Promise<boolean>;
  // Notes whose first file record waits only for their open editing session to end.
  firstExportsHeldOpen(): Promise<string[]>;
  recoverOrigin(): Promise<RecoverRelayOriginResult>;
  claim(): Promise<void>;
  bootstrapJoinIdentity(
    identity: RelayWorkspaceIdentity | null,
    initialize?: () => Promise<void>,
  ): Promise<void>;
  probe(): Promise<ProbeRelayWorkspaceResult>;
  uploadKeyEnvelope(input: {
    envelopeJson: string;
    ifMatch?: string;
  }): Promise<KeyEnvelopeUploadResult>;
  downloadKeyEnvelope(): Promise<KeyEnvelopeDownloadResult>;
  pullSharedChannel(input: {
    shareId: string;
    channelWireId: string;
    signal?: AbortSignal;
    // Called after each page whose ops the engine applied. The engine commits
    // a page before the next one is requested, so a caller learns of applied
    // ops even when a later page fails.
    onApplied?: () => void;
  }): Promise<PullSharedChannelResult>;
  pushSharedChannel(input: {
    shareId: string;
    channelWireId: string;
    // A received canvas's Room: what this push may send (`RoomPushMode`).
    // Without it, a joined workspace's channel sends everything.
    mode?: RoomPushMode;
    // Sets this view's unsent posts aside for good instead of sending them.
    // Only a Room's push, with a mode, withholds.
    withhold?: true;
    // The posts to say where each stands once the push returns.
    posts?: string[];
  }): Promise<PushSharedChannelResult>;
  // A joined workspace's own posts in its Groups and comments on its files,
  // with Comment or Edit somewhere.
  pushShareViewChat(input: {
    shareId: string;
    grantedSelector: GrantedSelector;
    reach?: ListedReach | null;
  }): Promise<PushSharedChannelResult>;
  pullShareView(input: {
    shareId: string;
    // The selector the relay stated for this share, pinned on first read.
    // Required, because the engine has no unscoped pull: a caller that cannot
    // resolve a selector must skip its refresh, not widen it.
    grantedSelector: GrantedSelector;
    // A membership's stored reach. A page the relay selected under another
    // reach applies nothing, and the pull stops with `reachChanged`.
    reach?: ListedReach | null;
    // Called with each page's refusals BEFORE that page's cursor is
    // committed. A refusal is a durable fact — the commit moves permanently
    // past the op — so it has to be recorded first, or a later page that
    // fails takes the earlier page's reasons with it while its cursor stays
    // committed.
    recordRefusals?: (refusals: ShareViewRefusal[]) => Promise<void>;
    // Called with each page's changed paths before that page's cursor is
    // committed, so callers can persist collision exclusions first.
    recordCollisions?: (paths: readonly string[]) => Promise<void>;
    // Called after the page is applied but before any collision work or cursor
    // advance. A received-share projection can therefore persist recovery
    // debt for every applied page, even if fetching a later page fails.
    recordChangedPaths?: (paths: readonly string[]) => Promise<void>;
    // Asked when the relay refuses a page. Every refused read is the same 404,
    // and so can be a file the owner saved again before its download.
    // While the share stands, that page is read once more: its new list names
    // only the new version. Without this, a refusal ends the share.
    shareStands?: () => Promise<boolean>;
  }): Promise<PullShareViewResult>;
  // Give an Edit share view the sync identity its proposal lane needs. Run at
  // open and on refresh. The engine writes the row once and later calls answer
  // "already-recorded".
  //
  // Takes the pinned selector and no share id. `sync_identity` is per
  // WORKSPACE and a share view mirrors exactly one share, so the id it would
  // carry decides nothing. The selector admits only Edit because only that
  // level can submit a document proposal.
  //
  // The identity components are minted by the ENGINE, the same way sync.claim
  // mints its own. The origin is a REPLICA id — the relay namespaces this
  // recipient's ops by share, authenticated member, and replica — so it must never be the
  // recipient's user id, which two of their devices would share. Minting it
  // engine-side is also what makes a refresh safe: the durable row is the
  // record, so nothing here has to remember an id between calls.
  recordShareViewIdentity(input: {
    grantedSelector: GrantedSelector;
    reach?: ListedReach | null;
  }): Promise<RecordShareViewIdentityResult>;

  // This replica's own edits of the shared files, offered to the
  // granter to accept or decline. Takes the same pinned selector, for the
  // same reason, and the engine offers nothing below `edit`.
  submitShareProposal(input: {
    shareId: string;
    grantedSelector: GrantedSelector;
    reach?: ListedReach | null;
    // The idempotency key for one submit. The caller owns it so a retry of
    // the same intent answers with the proposal the relay already holds
    // instead of opening a second one.
    submitId: string;
  }): Promise<SubmitShareProposalResult>;

  // This replica's changes to a Collection's own files, written directly
  // into the granter's workspace (ADR 0013). Every other change stays for
  // Send changes. The engine writes nothing below `edit`.
  pushDirectWrites(input: {
    shareId: string;
    grantedSelector: GrantedSelector;
    reach?: ListedReach | null;
    admin?: boolean;
  }): Promise<PushDirectWritesResult>;

  // What a push that stopped in transit left unsent. A local read.
  directWritesWaiting(input: { shareId: string }): Promise<DirectWritesWaiting>;
}

export interface EngineRelayClientOptions {
  onRefusalsChanged?(): void;
  // After each share view page that brought files: how many distinct files
  // this pull has read so far. The open dialog counts a first pull with it.
  onShareViewPullProgress?(progress: { workspaceId: string; shareId: string; files: number }): void;
  sessions: EngineWorkspaceSessions;
  routes: RelayTransportRouteGuard;
  /** Closes the captured binding without re-entering this client's request lane. */
  closeWorkspaceBinding?(workspace: EngineWorkspace): Promise<void>;
  allowInsecureLoopbackForTests?: boolean;
  requestDeadlineMs?: number;
}

const DEFAULT_RELAY_REQUEST_DEADLINE_MS = 30_000;

export class EngineRelayClient {
  private readonly onRefusalsChanged: EngineRelayClientOptions["onRefusalsChanged"];
  private readonly onShareViewPullProgress: EngineRelayClientOptions["onShareViewPullProgress"];
  private readonly sessions: EngineWorkspaceSessions;
  private readonly routes: RelayTransportRouteGuard;
  private readonly closeWorkspaceBinding: (workspace: EngineWorkspace) => Promise<void>;
  private readonly allowInsecureLoopbackForTests: boolean;
  private readonly requestDeadlineMs: number;
  private readonly activeLocations = new Map<string | symbol, string>();
  private readonly boundWorkspaces = new Map<string | symbol, EngineWorkspace>();
  private readonly lanes = new Map<string | symbol, Promise<void>>();

  constructor(options: EngineRelayClientOptions) {
    this.onRefusalsChanged = options.onRefusalsChanged;
    this.onShareViewPullProgress = options.onShareViewPullProgress;
    this.sessions = options.sessions;
    this.routes = options.routes;
    this.closeWorkspaceBinding =
      options.closeWorkspaceBinding ??
      ((workspace) => this.sessions.closeWorkspaceBinding(workspace).catch(() => undefined));
    this.allowInsecureLoopbackForTests = options.allowInsecureLoopbackForTests === true;
    this.requestDeadlineMs = options.requestDeadlineMs ?? DEFAULT_RELAY_REQUEST_DEADLINE_MS;
  }

  bind(input: {
    workspaceId: string;
    rootPath: string;
    accountId?: string;
    attachmentId?: symbol;
    shareMount?: true;
    relay: Pick<SyncRelayConnection, "baseUrl" | "token">;
  }): EngineRelayWorkspaceClient {
    const workspace: EngineWorkspace = {
      workspaceId: input.workspaceId,
      rootPath: input.rootPath,
      ...(input.attachmentId !== undefined ? { attachmentId: input.attachmentId } : {}),
      ...(input.shareMount === true ? { shareMount: true } : {}),
    };
    this.routes.bind({
      ...input,
      allowInsecureLoopbackForTests:
        this.allowInsecureLoopbackForTests ||
        allowInsecureLoopbackRelayForTests(input.relay.baseUrl),
    });
    if (workspace.shareMount === true) {
      this.sessions.rememberShareMount({ ...workspace, shareMount: true });
    }
    const workspaceKey = this.workspaceKey(workspace);
    this.boundWorkspaces.set(workspaceKey, workspace);
    const connectionKey = `${input.rootPath}\u0000${input.relay.token}`;
    let accountChecked = false;
    const requestFor = async (
      targetWorkspace: EngineWorkspace,
      method: string,
      params: Record<string, JsonValue | undefined>,
      cancelSignal?: AbortSignal,
    ): Promise<JsonValue> =>
      await runInKeyedLane(this.lanes, workspaceKey, async () => {
        cancelSignal?.throwIfAborted();
        if (this.activeLocations.get(workspaceKey) !== connectionKey) {
          await this.closeWorkspaceBinding(workspace);
          this.activeLocations.set(workspaceKey, connectionKey);
        }
        try {
          return await this.sessions.run(
            targetWorkspace,
            async ({ client, workspace: handle }) => {
              this.retainBoundWorkspace(workspaceKey, workspace);
              const requester = new WorkspaceDaemonRequester(client);
              if (!accountChecked && input.accountId !== undefined) {
                await requester.request(
                  "sync.resetClaimRefusal",
                  {
                    workspaceId: workspace.workspaceId,
                    accountId: input.accountId,
                  },
                  { workspace: handle, deadlineMs: this.requestDeadlineMs },
                );
                accountChecked = true;
              }
              cancelSignal?.throwIfAborted();
              return await requester.request(method, params, {
                workspace: handle,
                deadlineMs: this.requestDeadlineMs,
                cancelSignal,
              });
            },
            { retryTransportErrors: true, abandonAtQuit: true },
          );
        } catch (error) {
          translateRelayError(method, error);
        }
      });
    const request = async (
      method: string,
      params: Record<string, JsonValue | undefined>,
    ): Promise<JsonValue> => await requestFor(workspace, method, params);
    const bootstrapRequest = async (
      method: string,
      params: Record<string, JsonValue | undefined>,
    ): Promise<JsonValue> =>
      await requestFor({ ...workspace, captureMode: "none" }, method, params);

    const commitCursor = async (
      cursor: Record<string, JsonValue | undefined>,
    ): Promise<CommitRelayCursorResult> => {
      const result = decodeOrdinarySyncResult(
        "sync.commitCursor",
        await request("sync.commitCursor", {
          workspaceId: workspace.workspaceId,
          pendingCursor: cursor,
        }),
      );
      return { sharingDeclined: result.sharingDeclined };
    };

    const appendDeclines = (
      target: SharingDeclined[],
      source: readonly SharingDeclined[],
    ): void => {
      for (const declined of source) {
        const index = target.findIndex(
          (item) => item.versionId === declined.versionId && item.objectId === declined.objectId,
        );
        if (index >= 0) target[index] = declined;
        else if (target.length < MAX_REPORTED_REFUSALS) target.push(declined);
      }
    };

    const claimWith = async (requester: typeof request): Promise<void> => {
      const result = resultRecord(
        await requester("sync.claim", {
          workspaceId: workspace.workspaceId,
          ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
        }),
        "sync.claim",
      );
      if (!booleanField(result, "claimed", "sync.claim")) {
        throw new Error("Rust engine sync.claim did not claim the workspace.");
      }
    };
    const claim = async (): Promise<void> => await claimWith(request);

    const adoptJoinIdentity = async (
      identity: RelayWorkspaceIdentity,
      requester: typeof request,
    ): Promise<void> => {
      const result = resultRecord(
        await requester("sync.adoptJoinIdentity", {
          workspaceId: workspace.workspaceId,
          replicationEpoch: identity.replicationEpoch,
          streamIdentity: identity.streamIdentity,
        }),
        "sync.adoptJoinIdentity",
      );
      if (!booleanField(result, "adopted", "sync.adoptJoinIdentity")) {
        throw new Error("Rust engine sync.adoptJoinIdentity did not adopt the relay identity.");
      }
    };

    return {
      push: async () => {
        const result = decodeOrdinarySyncResult(
          "sync.push",
          await request("sync.push", { workspaceId: workspace.workspaceId }),
        );
        if ("fileSending" in result)
          return {
            pushed: 0,
            hasMore: true,
            originsPushed: [],
            ownerAdmissionPending: [],
            sharingDeclined: [],
            fileSending: true,
          };
        return {
          pushed: result.pushed,
          hasMore: result.hasMore,
          // The daemon owns all origin selection; desktop callers only consume
          // the count, so no origin identifiers cross the process boundary.
          originsPushed: [],
          ownerAdmissionPending: result.ownerAdmissionPending,
          sharingDeclined: result.sharingDeclined,
        };
      },
      sendLargeFiles: async () =>
        decodeOrdinarySyncResult(
          "sync.sendLargeFiles",
          await request("sync.sendLargeFiles", { workspaceId: workspace.workspaceId }),
        ),
      pull: async (runBatch, filesArriving) => {
        let fetched = 0;
        let applied = 0;
        let skipped = 0;
        let conflictsOpened = 0;
        let nextCursor = 0;
        let previousCursor: number | null = null;
        let refetches = 0;
        let refetched = false;
        let referencesChanged = false;
        const fetchAgain = (error: unknown) => {
          if (!isSpentPullToken(error) || refetches >= MAX_PULL_REFETCHES) throw error;
          refetches += 1;
          refetched = true;
          console.warn("[desktop] a pull page was used up before it finished; fetching again");
          return { status: "retry" as const };
        };
        const declines: SharingDeclined[] = [];
        const changed = new Map<
          string,
          {
            versionId: string;
            path: string;
            operation: "write" | "delete";
            contentKind: "text" | "binary" | "secret";
          }
        >();
        for (;;) {
          const fetch = decodeOrdinarySyncResult(
            "sync.fetchPull",
            await request("sync.fetchPull", { workspaceId: workspace.workspaceId }),
          );
          if ("filesArriving" in fetch) {
            await filesArriving?.();
            continue;
          }
          const { pageToken } = fetch;
          const result = await runBatch(async (materializePage) => {
            let answer: JsonValue;
            try {
              answer = await request("sync.applyPull", {
                workspaceId: workspace.workspaceId,
                pageToken,
              });
            } catch (error) {
              return fetchAgain(error);
            }
            const page = decodeOrdinarySyncResult("sync.applyPull", answer);
            if (page.status === "retry") return page;
            assertRelayPullProgress(
              "sync.applyPull",
              previousCursor,
              page.nextCursor,
              page.hasMore,
            );
            try {
              await materializePage(page.changedPaths);
              for (const path of page.changedPaths) {
                if (path.placement === "setAside") continue;
                changed.set(`${path.versionId}\0${path.path}`, path);
              }
              let committed: CommitRelayCursorResult;
              try {
                committed = await commitCursor(page.pendingCursor);
              } catch (error) {
                return fetchAgain(error);
              }
              refetches = 0;
              appendDeclines(declines, committed.sharingDeclined);
            } finally {
              this.onRefusalsChanged?.();
            }
            return page;
          });
          if (result.status === "retry") continue;
          referencesChanged ||= result.referencesChanged === true;
          const { nextCursor: pageCursor, hasMore } = result;
          previousCursor = pageCursor;
          nextCursor = pageCursor;
          fetched += result.fetched;
          applied += result.applied;
          skipped += result.skipped;
          conflictsOpened += result.conflictsOpened;
          appendDeclines(declines, result.sharingDeclined);
          if (!hasMore) break;
        }
        return {
          fetched,
          applied,
          skipped,
          conflictsOpened,
          refetched,
          ...(referencesChanged ? { referencesChanged } : {}),
          sharingDeclined: declines,
          fastForwardedPaths: [...changed.values()],
          nextCursor,
        };
      },
      commitCursor,
      collectionsWaiting: async () =>
        decodeWorkspaceResult(
          WORKSPACE_METHOD.syncCollectionsWaiting,
          await request(WORKSPACE_METHOD.syncCollectionsWaiting, {
            workspaceId: workspace.workspaceId,
          }),
        ).waiting,
      firstExportsHeldOpen: async () =>
        decodeWorkspaceResult(
          WORKSPACE_METHOD.syncFirstExportsHeldOpen,
          await request(WORKSPACE_METHOD.syncFirstExportsHeldOpen, {
            workspaceId: workspace.workspaceId,
          }),
        ).paths,
      recoverOrigin: async () => {
        const result = resultRecord(
          await request("sync.recoverOrigin", {
            workspaceId: workspace.workspaceId,
          }),
          "sync.recoverOrigin",
        );
        return {
          oldOriginId: stringField(result, "oldOriginId", "sync.recoverOrigin"),
          newOriginId: stringField(result, "newOriginId", "sync.recoverOrigin"),
          sharedPrefixLength: numberField(result, "sharedPrefixLength", "sync.recoverOrigin"),
          preservedOps: numberField(result, "preservedOps", "sync.recoverOrigin"),
        };
      },
      claim,
      bootstrapJoinIdentity: async (identity, initialize) => {
        try {
          if (identity === null) {
            await claimWith(bootstrapRequest);
          } else {
            await adoptJoinIdentity(identity, bootstrapRequest);
          }
          // Join-only initialization shares the capture-free binding. This
          // lets the product download and install a wrapped workspace key
          // before capture opens and before the first pull materializes files.
          await initialize?.();
        } finally {
          // The bootstrap session is intentionally capture-free. Close it so
          // activity.open creates the ordinary captured session only after the
          // authoritative coordinate is durable. Keep the relay route: the
          // first ordinary pull reopens this same client through it.
          await runInKeyedLane(this.lanes, workspaceKey, async () => {
            await this.sessions.closeWorkspace(workspace);
          });
        }
      },
      probe: async () => {
        const result = resultRecord(
          await request("sync.probe", { workspaceId: workspace.workspaceId }),
          "sync.probe",
        );
        return { hasContent: booleanField(result, "hasContent", "sync.probe") };
      },
      uploadKeyEnvelope: async ({ envelopeJson, ifMatch }) =>
        decodeKeyEnvelopeResult(
          KEY_ENVELOPE_METHOD.upload,
          await request(KEY_ENVELOPE_METHOD.upload, {
            workspaceId: workspace.workspaceId,
            envelopeJson,
            ...(ifMatch === undefined ? {} : { ifMatch }),
          }),
        ),
      downloadKeyEnvelope: async () =>
        decodeKeyEnvelopeResult(
          KEY_ENVELOPE_METHOD.download,
          await request(KEY_ENVELOPE_METHOD.download, {
            workspaceId: workspace.workspaceId,
          }),
        ),
      pullSharedChannel: async ({ shareId, channelWireId, onApplied, signal }) => {
        let fetched = 0;
        let applied = 0;
        let skipped = 0;
        let nextCursor = 0;
        let previousCursor: number | null = null;
        for (;;) {
          const result = resultRecord(
            await requestFor(
              workspace,
              "share.channel.pull",
              {
                workspaceId: workspace.workspaceId,
                shareId,
                channelWireId,
              },
              signal,
            ),
            "share.channel.pull",
          );
          const pageCursor = numberField(result, "nextCursor", "share.channel.pull");
          const hasMore = booleanField(result, "hasMore", "share.channel.pull");
          assertRelayPullProgress("share.channel.pull", previousCursor, pageCursor, hasMore);
          previousCursor = pageCursor;
          nextCursor = pageCursor;
          const pageApplied = numberField(result, "applied", "share.channel.pull");
          fetched += numberField(result, "fetched", "share.channel.pull");
          applied += pageApplied;
          skipped += numberField(result, "skipped", "share.channel.pull");
          if (pageApplied > 0) onApplied?.();
          signal?.throwIfAborted();
          if (!hasMore) break;
        }
        return {
          fetched,
          applied,
          skipped,
          nextCursor,
        };
      },
      pushSharedChannel: async ({ shareId, channelWireId, mode, withhold, posts }) => {
        const result = resultRecord(
          await request("share.channel.push", {
            workspaceId: workspace.workspaceId,
            shareId,
            channelWireId,
            ...(mode ? { mode } : {}),
            ...(withhold ? { withhold } : {}),
            ...(posts ? { posts } : {}),
          }),
          "share.channel.push",
        );
        const states = result.posts;
        if (
          states !== undefined &&
          (!Array.isArray(states) ||
            !states.every(
              (post) =>
                typeof post === "object" &&
                post !== null &&
                !Array.isArray(post) &&
                typeof post.messageId === "string" &&
                post.messageId !== "" &&
                (SHARED_POST_STATES as readonly unknown[]).includes(post.state),
            ))
        ) {
          throw new Error(
            "Rust engine share.channel.push.posts must name each post and where it stands.",
          );
        }
        const named = (states ?? []) as NonNullable<PushSharedChannelResult["posts"]>;
        // A Room push that failed still says where each post stands.
        if (result.failed !== undefined) {
          const failed = parseWireError(result.failed);
          if (!failed) {
            throw new Error("Rust engine share.channel.push.failed must say why the push failed.");
          }
          let cause: unknown;
          try {
            translateRelayError("share.channel.push", new DaemonRefusalError(failed, undefined));
          } catch (error) {
            cause = error;
          }
          throw new SharedChannelPushError(named, { cause });
        }
        return {
          pushed: numberField(result, "pushed", "share.channel.push"),
          ...(states ? { posts: named } : {}),
        };
      },
      pushShareViewChat: async ({ shareId, grantedSelector, reach }) => {
        const result = resultRecord(
          await request("share.view.pushChat", {
            workspaceId: workspace.workspaceId,
            shareId,
            grantedSelector: engineGrantedSelector(grantedSelector, reach),
          }),
          "share.view.pushChat",
        );
        return {
          pushed: numberField(result, "pushed", "share.view.pushChat"),
        };
      },
      recordShareViewIdentity: async ({ grantedSelector, reach }) => {
        const result = resultRecord(
          await request("share.view.recordIdentity", {
            workspaceId: workspace.workspaceId,
            grantedSelector: engineGrantedSelector(grantedSelector, reach),
          }),
          "share.view.recordIdentity",
        );
        const identity = stringField(result, "identity", "share.view.recordIdentity");
        // Fail closed on an answer this build cannot read: an unknown state
        // is not a narrower one, and reporting it as recorded would claim a
        // row nobody checked.
        if (
          identity !== "recorded" &&
          identity !== "already-recorded" &&
          identity !== "not-required"
        ) {
          throw new Error(
            `Rust engine share.view.recordIdentity returned an unknown identity state: ${identity}`,
          );
        }
        return { identity };
      },
      submitShareProposal: async ({ shareId, grantedSelector, reach, submitId }) => {
        const result = resultRecord(
          await request("share.proposal.submit", {
            workspaceId: workspace.workspaceId,
            shareId,
            grantedSelector: engineGrantedSelector(grantedSelector, reach),
            submitId,
          }),
          "share.proposal.submit",
        );
        const submitted = numberField(result, "submitted", "share.proposal.submit");
        const proposalId = nullableStringField(result, "proposalId", "share.proposal.submit");
        // The two fields state one fact between them: a proposal exists, and
        // it holds these changes. Either half alone is a result no caller can
        // act on — an id with nothing in it, or changes with nothing to show
        // the sender or to withdraw.
        if ((proposalId === null) !== (submitted === 0)) {
          throw new Error(
            "Rust engine share.proposal.submit disagreed with itself about " +
              "whether it opened a proposal.",
          );
        }
        return {
          submitted,
          proposalId,
          skippedOutsideShare: numberField(result, "skippedOutsideShare", "share.proposal.submit"),
          morePending: booleanField(result, "morePending", "share.proposal.submit"),
        };
      },
      pushDirectWrites: async ({ shareId, grantedSelector, reach, admin = false }) => {
        const method = "share.direct.push";
        const result = resultRecord(
          await request(method, {
            workspaceId: workspace.workspaceId,
            shareId,
            grantedSelector: engineGrantedSelector(grantedSelector, reach),
            admin,
          }),
          method,
        );
        if (!Array.isArray(result.writes)) {
          throw new Error(`Rust engine ${method} returned no writes.`);
        }
        return {
          writes: result.writes.map((write) => directWriteReport(write, method)),
          morePending: booleanField(result, "morePending", method),
        };
      },
      directWritesWaiting: async ({ shareId }) => {
        const method = "share.direct.waiting";
        const result = resultRecord(
          await request(method, { workspaceId: workspace.workspaceId, shareId }),
          method,
        );
        return {
          pages: numberField(result, "pages", method),
          collectionWrites: numberField(result, "collectionWrites", method),
          morePending: booleanField(result, "morePending", method),
        };
      },
      pullShareView: async ({
        shareId,
        grantedSelector,
        reach,
        recordRefusals,
        recordCollisions,
        recordChangedPaths,
        shareStands,
      }) => {
        let fetched = 0;
        let applied = 0;
        let skipped = 0;
        let refusalCount = 0;
        const refusals: Array<{
          originId: string;
          originSeq: number;
          opKind: string;
          code: string;
          detail: string;
        }> = [];
        let nextCursor = 0;
        let previousCursor: number | null = null;
        let finalCursor: Record<string, JsonValue | undefined> | null = null;
        let reachChanged: ShareReachSignatures | undefined;
        const changed = new Map<
          string,
          {
            path: string;
            operation: "write" | "delete";
            contentKind: "text" | "binary";
          }
        >();
        const requestPage = () =>
          request("share.view.pull", {
            workspaceId: workspace.workspaceId,
            shareId,
            // Every dimension, always. Dropping the paths leaves a grant
            // that selects everything under a version; dropping the version
            // leaves one the engine refuses outright; dropping the level
            // leaves one the engine cannot read and refuses too.
            grantedSelector: engineGrantedSelector(grantedSelector, reach),
          });
        let waits = 0;
        for (;;) {
          const page = await requestPage().catch(async (error: unknown) => {
            if (!(error instanceof ShareUnavailableError)) throw error;
            // The page may have applied changes before the relay refused it.
            // No later page need report them, and an ended share's refresh
            // clears its marker, so they are synced here.
            await request("automations.makeDurable", {});
            if (!(await shareStands?.())) throw error;
            return requestPage().catch((again: unknown) => {
              throw again instanceof ShareUnavailableError
                ? new Error("A shared file changed while dohc was downloading it. Try again.")
                : again;
            });
          });
          const result = resultRecord(page, "share.view.pull");
          // A save waits for the refresh, so the refresh does not wait for the
          // whole file.
          if (result.filesArriving === true) {
            if (++waits >= MAX_SHARED_FILE_WAITS) throw new SharedFileArrivingError();
            continue;
          }
          waits = 0;
          // The engine closed the copy: the visibility changed, and the old
          // store answers only its rebuild now. Nothing applied and no cursor
          // commits.
          if (result.rebuildId !== undefined) {
            const closedReach = reachSignatures(result.reachChanged, "share.view.pull");
            if (!closedReach) {
              throw new Error("Rust engine share.view.pull closed the copy without a reach.");
            }
            return {
              fetched,
              applied,
              skipped,
              refusals,
              refusalCount,
              changedPaths: [...changed.values()],
              nextCursor,
              reachChanged: closedReach,
              rebuildId: stringField(result, "rebuildId", "share.view.pull"),
              commitCursor: async () => {},
            };
          }
          const cursor = pendingCursor(result.pendingCursor, "share.view.pull");
          const pageCursor = numberField(result, "nextCursor", "share.view.pull");
          const hasMore = booleanField(result, "hasMore", "share.view.pull");
          // The end of the log can send the copy back for comments of files that came since.
          const goesBack = result.goesBack === true;
          if (!goesBack)
            assertRelayPullProgress("share.view.pull", previousCursor, pageCursor, hasMore);
          previousCursor = goesBack ? null : pageCursor;
          nextCursor = pageCursor;
          // A page the relay selected under another reach applied nothing, and
          // its cursor is where the last page left it.
          reachChanged = reachSignatures(result.reachChanged, "share.view.pull");
          if (reachChanged) {
            finalCursor = cursor;
            break;
          }
          fetched += numberField(result, "fetched", "share.view.pull");
          applied += numberField(result, "applied", "share.view.pull");
          skipped += numberField(result, "skipped", "share.view.pull");
          // Every page's refusals, not just the last: a share can go stale on
          // a page the caller never sees the end of.
          const pageRefusals = shareViewRefusals(result.refusals, "share.view.pull");
          refusalCount += pageRefusals.length;
          // Bounded: the durable record holds every reason (it is written
          // below, before this page's cursor commits), so this aggregate only
          // has to carry enough to log and to show. Without the cap a relay
          // that refuses on every page grows this array with its log.
          for (const refusal of pageRefusals) {
            if (refusals.length >= MAX_REPORTED_REFUSALS) break;
            refusals.push(refusal);
          }
          // Record before the commit below. Once that cursor is committed the
          // pull never offers these ops again, so a throw on a later page must
          // not be able to take the reason with it.
          if (pageRefusals.length > 0) await recordRefusals?.(pageRefusals);
          const pageChangedPaths = changedPaths(result.changedPaths, "share.view.pull");
          if (pageChangedPaths.length > 0) {
            const paths = pageChangedPaths.map((path) => path.path);
            await recordChangedPaths?.(paths);
            await recordCollisions?.(paths);
          }
          for (const path of pageChangedPaths) {
            changed.set(path.path, path);
          }
          if (pageChangedPaths.length > 0) {
            this.onShareViewPullProgress?.({
              workspaceId: workspace.workspaceId,
              shareId,
              files: changed.size,
            });
          }
          if (!hasMore) {
            finalCursor = cursor;
            break;
          }
          await commitCursor(cursor);
        }
        if (!finalCursor) {
          throw new Error("Rust engine share.view.pull returned no final cursor.");
        }
        return {
          fetched,
          applied,
          skipped,
          refusals,
          refusalCount,
          changedPaths: [...changed.values()],
          nextCursor,
          ...(reachChanged ? { reachChanged } : {}),
          // Share-view pulls do not surface `sharingDeclined` (out of scope
          // for share views) — discard the richer relay-cursor result the
          // shared `commitCursor` closure now returns.
          commitCursor: async () => {
            await commitCursor(finalCursor);
          },
        };
      },
    };
  }

  async closeWorkspace(workspace: string | EngineWorkspace): Promise<void> {
    const workspaceId = typeof workspace === "string" ? workspace : workspace.workspaceId;
    const workspaceKey = this.workspaceKey(workspace);
    await runInKeyedLane(this.lanes, workspaceKey, async () => {
      const registered = this.boundWorkspaces.get(workspaceKey);
      const descriptor = registered ?? (typeof workspace === "string" ? null : workspace);
      await this.sessions.closeWorkspace(descriptor ?? workspace);
      this.activeLocations.delete(workspaceKey);
      if (this.boundWorkspaces.get(workspaceKey) === registered) {
        this.boundWorkspaces.delete(workspaceKey);
      }
      if (descriptor !== null && !this.hasBoundLocation(workspaceId, descriptor.rootPath)) {
        this.routes.releaseLocation(workspaceId, descriptor.rootPath);
      }
      if (!this.hasBoundWorkspace(workspaceId)) {
        this.routes.releaseWorkspace(workspaceId);
      }
    });
  }

  async closeAll(options?: { accountChanged?: boolean }): Promise<void> {
    const results = await Promise.allSettled(
      [...this.boundWorkspaces.values()].map(async (workspace) => {
        try {
          if (options?.accountChanged) {
            await runInKeyedLane(this.lanes, this.workspaceKey(workspace), async () => {
              await this.sessions.run(workspace, async ({ client, workspace: handle }) => {
                await new WorkspaceDaemonRequester(client).request(
                  "sync.resetClaimRefusal",
                  { workspaceId: workspace.workspaceId },
                  { workspace: handle, deadlineMs: this.requestDeadlineMs },
                );
              });
            });
          }
        } finally {
          await this.closeWorkspace(workspace);
        }
      }),
    );
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        "Rust engine relay sessions did not all close.",
      );
    }
  }

  private workspaceKey(workspace: string | EngineWorkspace): string | symbol {
    return typeof workspace === "string"
      ? workspace
      : (workspace.attachmentId ?? workspace.workspaceId);
  }

  private hasBoundWorkspace(workspaceId: string): boolean {
    return [...this.boundWorkspaces.values()].some(
      (workspace) => workspace.workspaceId === workspaceId,
    );
  }

  private retainBoundWorkspace(workspaceKey: string | symbol, workspace: EngineWorkspace): void {
    this.boundWorkspaces.set(workspaceKey, workspace);
    for (const [candidateKey, candidate] of this.boundWorkspaces) {
      if (candidateKey === workspaceKey || candidate.workspaceId !== workspace.workspaceId) {
        continue;
      }
      this.boundWorkspaces.delete(candidateKey);
      this.activeLocations.delete(candidateKey);
      if (!this.hasBoundLocation(candidate.workspaceId, candidate.rootPath)) {
        this.routes.releaseLocation(candidate.workspaceId, candidate.rootPath);
      }
    }
  }

  private hasBoundLocation(workspaceId: string, rootPath: string): boolean {
    return [...this.boundWorkspaces.values()].some(
      (workspace) => workspace.workspaceId === workspaceId && workspace.rootPath === rootPath,
    );
  }
}
