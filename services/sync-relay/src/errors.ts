import { ClientClosedRequest, jsonResponse, RefusedRequest } from "@dohc/service-http";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { LINK_REFUSALS } from "@dohc/security-contract/link-refusal";
import { serverLogLine, serverLogSite } from "./serverLogWords";

export const RELAY_ERROR_STATUSES = Object.freeze({
  ambiguous_selector: 400,
  api_version_too_new: 400,
  api_version_too_old: 400,
  app_collection_missing: 410,
  authorship_mismatch: 403,
  settlement_proof_budget: 503,
  automation_host_rate_limited: 429,
  automation_press_rate_limited: 429,
  bad_request: 400,
  blob_missing: 422,
  blob_not_found: 404,
  collection_write_rate_limited: 429,
  conflict: 409,
  "restore-in-progress": 409,
  "edits-pending": 409,
  "host-diverged": 409,
  "host-paused": 409,
  "host-no-edit-grant": 409,
  "host-moved": 409,
  "host-start-failed": 409,
  "host-not-loaded": 409,
  "proposal-file-live": 409,
  dependents_changed: 409,
  discussion_limit_reached: 413,
  discussion_rate_limited: 429,
  empty_selector: 400,
  epoch_superseded: 409,
  held_read_busy: 429,
  identity_not_recognized: 409,
  identity_required: 409,
  internal_error: 500,
  invalid_access: 400,
  invalid_chat: 400,
  invalid_path: 400,
  invalid_version: 400,
  key_envelope_not_found: 404,
  link_discussion_blocked: 403,
  link_discussion_paused: 403,
  link_name_already_set: 409,
  link_read_rate_limited: 429,
  method_not_allowed: 405,
  not_found: 404,
  notice_list_full: 409,
  notice_rate_limited: 429,
  notice_refused: 403,
  payload_too_large: 413,
  personal_agent_edit_needed: 403,
  personal_agent_not_collection: 403,
  personal_agent_out_of_reach: 403,
  personal_agent_room_shared: 403,
  personal_agent_unavailable: 503,
  personal_agent_view_only: 403,
  presence_capacity: 429,
  quota_exceeded: 413,
  secret_path: 400,
  self_share: 400,
  server_busy: 503,
  server_copies_off: 404,
  share_op_rejected: 403,
  share_read_only: 403,
  sign_in_again: 403,
  share_access_removed: 404,
  share_access_rate_limited: 429,
  stale: 409,
  stream_identity_mismatch: 409,
  too_many_paths: 400,
  unknown_chat_op: 403,
  member_exists: 409,
  member_removed: 409,
  members_forbidden: 403,
  dataset_kept_by_owner: 404,
  workspace_full: 409,
  workspace_name_required: 400,
  workspace_share_managed: 409,
} as const);

export type RelayErrorCode = keyof typeof RELAY_ERROR_STATUSES;

export type RelayErrorDefinition<Code extends RelayErrorCode = RelayErrorCode> = Readonly<{
  code: Code;
  status: (typeof RELAY_ERROR_STATUSES)[Code];
}>;

export const RELAY_ERRORS = Object.freeze(
  Object.fromEntries(
    Object.entries(RELAY_ERROR_STATUSES).map(([code, status]) => [
      code,
      Object.freeze({ code, status }),
    ]),
  ),
) as Readonly<{ [Code in RelayErrorCode]: RelayErrorDefinition<Code> }>;

// The message a code carries unless the throw site says otherwise. A refusal
// deliberately says no more than its code: which op failed, which selector
// kind, or which bound tripped would let a probing caller map the share.
export const RELAY_ERROR_MESSAGES: Readonly<Record<RelayErrorCode, string>> = Object.freeze({
  ambiguous_selector: "a chat share must not also carry paths or versionId",
  api_version_too_new: "this relay is older than the dohc that sent the request",
  api_version_too_old: "this relay needs a newer dohc",
  app_collection_missing: LINK_REFUSALS.app_collection_missing.error,
  authorship_mismatch: "chat op author does not match the authenticated actor",
  settlement_proof_budget: "settlement proof exceeds the per-push verification budget",
  automation_host_rate_limited: "too many automation host changes",
  automation_press_rate_limited: "too many button presses",
  bad_request: "bad request",
  blob_missing: "log append references a blob not stored on the relay",
  blob_not_found: "blob not found",
  collection_write_rate_limited: "too many direct writes",
  conflict: "conflict",
  "restore-in-progress": "Stop live editing is waiting. You can keep editing.",
  "edits-pending": "Live editing did not stop. Recent edits have not reached the server yet.",
  "host-diverged":
    "Live editing did not stop. The server's copy of this workspace no longer matches the synced one. Contact the server's operator.",
  "host-paused":
    "Live editing did not stop. Recent edits have not reached the server yet. Resume live editing to send them, then stop it.",
  "host-no-edit-grant":
    "Live editing did not stop. The server may hold recent edits, but it only loads documents shared with Edit access. Share this one with Edit access again, then try again.",
  "host-moved":
    "Live editing did not stop. The server may hold recent edits, but it only loads this document from {path}. Put it back there, then try again.",
  "host-start-failed":
    "Live editing did not stop. The server could not load this document and may hold recent edits. Contact the server's operator, then try again.",
  "host-not-loaded":
    "Live editing did not stop. The server has not loaded this document yet and may hold recent edits to it. Try again in a moment.",
  "proposal-file-live":
    "dohc could not accept these changes because a file in them is being edited live. Stop live editing for it with dohc document stop, or ask your agent to, then accept them.",
  dependents_changed: "active dependent grants changed",
  discussion_limit_reached: "discussion message limit reached",
  discussion_rate_limited: "discussion message rate limit reached",
  empty_selector: "selector is empty",
  epoch_superseded: "replication epoch has been superseded",
  held_read_busy: "another held document read is running",
  // The coordinate is unknown or newer, not proven stale: clients keep local
  // state and must not discard or reseed it.
  identity_not_recognized: "replication coordinate is not recognized",
  identity_required: "this workspace requires replication identity",
  internal_error: "internal error",
  invalid_access: "access is invalid",
  invalid_chat: "chat is not shareable",
  invalid_path: "path is invalid",
  invalid_version: "versionId is invalid",
  key_envelope_not_found: "key envelope not found",
  link_discussion_blocked: "link discussion writes are blocked",
  link_discussion_paused: "link discussion writes are paused",
  link_name_already_set: "this link's name is already set",
  link_read_rate_limited: LINK_REFUSALS.link_read_rate_limited.error,
  method_not_allowed: "method not allowed",
  not_found: "not found",
  notice_list_full: "the recipient has too many unread notices",
  notice_rate_limited: "too many notices",
  notice_refused: "notice refused",
  payload_too_large: "payload too large",
  personal_agent_edit_needed:
    "This agent needs Edit to change this workspace's pages and Collections. Its owner can change that in Settings › Agents.",
  personal_agent_not_collection:
    "Edit lets this agent change Collections. It can't write other files.",
  personal_agent_out_of_reach:
    "This agent can't reach this workspace. Its owner can change that in Settings › Agents.",
  personal_agent_room_shared: "This agent doesn't take part in shared Rooms.",
  personal_agent_unavailable: "dohc can't check this agent's sign-in right now. Try again shortly.",
  personal_agent_view_only:
    "This agent can read this workspace but not post in it. Its owner can change that in Settings › Agents.",
  presence_capacity: "presence is at capacity",
  quota_exceeded: "workspace quota exceeded",
  secret_path: "path is a secret",
  self_share: "a share needs a recipient other than yourself",
  server_busy: "Your server is busy. Try again later.",
  server_copies_off: "This server doesn't keep workspace copies.",
  share_op_rejected: "an op is outside this share",
  share_read_only: "this share does not accept appends",
  sign_in_again: "Your password changed since this browser signed in. Sign in again first.",
  share_access_removed: "The owner removed your access.",
  share_access_rate_limited: "Too many share access checks. Try again later.",
  stale: "the file changed since you read it",
  stream_identity_mismatch: "stream identity does not match",
  too_many_paths: "too many paths",
  unknown_chat_op: "unrecognized chat op cannot be authorship-verified",
  member_exists: "That person is already in this workspace or has an invite.",
  member_removed:
    "That account was removed from this workspace. Let it back in from the Members page.",
  members_forbidden: "Only the owner or an admin can do this.",
  dataset_kept_by_owner: "This Collection is kept on the Owner's computer, not on this server.",
  workspace_full: "This workspace has as many people as it can hold.",
  workspace_name_required: "Name the workspace before inviting people.",
  workspace_share_managed: "Change who is in this workspace on its Members page.",
});

export type SessionHostState =
  | "running without this document (server copy diverged)"
  | "running without this document (paused)"
  | "running without this document (no Edit grant)"
  | `running without this document (moved from ${string})`
  | "couldn't start"
  | "starting"
  | "restarting"
  | "running, document not loaded yet";

export type SessionHostStopRefusal = Readonly<{
  code:
    | "host-diverged"
    | "host-paused"
    | "host-no-edit-grant"
    | "host-moved"
    | "host-start-failed"
    | "host-not-loaded";
  sessionHost: SessionHostState;
  path?: string;
}>;

/** The limit a quota refusal hit. Only the workspace owner's own routes answer with it. */
export interface QuotaLimit {
  scope: "account" | "workspace";
  unit: "bytes" | "workspaces" | "publications";
  limit: number;
  actual: number;
}

/** An error the relay answers with its own status, code, and message. */
export class RelayError extends Error {
  readonly statusCode: number;
  limit?: QuotaLimit;
  /** `proposal-file-live`: the files edited live, so the owner can stop live editing for each. */
  files?: readonly { objectId: string; path: string | null }[];
  /** How long to wait before asking again, when it isn't the code's usual time. */
  retryAfterSeconds?: number;

  constructor(
    readonly code: RelayErrorCode,
    message: string = RELAY_ERROR_MESSAGES[code],
    statusCode: number = RELAY_ERROR_STATUSES[code],
    readonly sessionHost?: SessionHostState,
    readonly path?: string,
  ) {
    super(
      code === "host-moved" && path !== undefined ? message.replace("{path}", () => path) : message,
    );
    this.statusCode = statusCode;
  }
}

export function relayError(code: RelayErrorCode, message?: string): RelayError {
  return new RelayError(code, message);
}

/** A check that passed, or its own refusal thrown. */
export function passed<
  R extends { ok: true } | { ok: false; code: RelayErrorCode; message: string },
>(check: R): Extract<R, { ok: true }> {
  if (check.ok) return check as Extract<R, { ok: true }>;
  const { code, message } = check as Extract<R, { ok: false }>;
  throw relayError(code, message);
}

export function badRequest(message: string): RelayError {
  return new RelayError("bad_request", message);
}

export function unconfirmed(what: string): RelayError {
  return relayError("server_busy", `Your server could not confirm ${what} yet. Try again.`);
}

export function sessionRateLimited(): RelayError {
  return relayError(
    "server_busy",
    "This sign-in is asking faster than your server answers. Try again shortly.",
  );
}

export function notFound(): RelayError {
  return new RelayError("not_found");
}

/** Whether the server was too busy to check the request, which refuses nothing and says to ask again. */
export function isServerBusy(error: unknown): error is RelayError {
  return error instanceof RelayError && error.code === "server_busy";
}

/** When to ask again, for an answer that says the server is busy. */
function retryAfter(code: RelayErrorCode): Record<string, string> {
  return code === "server_busy" || code === "personal_agent_unavailable"
    ? { "retry-after": "2" }
    : {};
}

export function errorBody(code: RelayErrorCode): Response {
  const status = RELAY_ERROR_STATUSES[code];
  return jsonResponse(
    { ok: false, error: RELAY_ERROR_MESSAGES[code], code },
    status,
    retryAfter(code),
  );
}

/**
 * The response for a thrown value. Relay errors and the auth layer's
 * `UnauthorizedError` answer with their own status and code. `owner`: the
 * request is the workspace owner's own, so a quota refusal shows its limit. Anything else
 * is unexpected (SQLite, the auth database): the server log shows only its
 * `serverLogLine` and `serverLogSite`, and the answer is a generic 500, never its message.
 */
function ownerQuotaMessage(limit: QuotaLimit, fallback: string): string {
  if (limit.scope !== "account") return fallback;
  if (limit.unit === "bytes") return "This account has reached its storage limit.";
  if (limit.unit === "workspaces") return "This account has reached its home limit.";
  return limit.limit === 0
    ? "Publishing apps is not enabled on this plan."
    : "This account has reached its published app limit.";
}

export function errorResponse(error: unknown, { owner = false } = {}): Response {
  if (error instanceof RelayError) {
    return jsonResponse(
      {
        ok: false,
        error: owner && error.limit ? ownerQuotaMessage(error.limit, error.message) : error.message,
        code: error.code,
        ...(error.sessionHost === undefined ? {} : { sessionHost: error.sessionHost }),
        ...(error.path === undefined ? {} : { path: error.path }),
        ...(error.files === undefined ? {} : { files: error.files }),
        // Someone else's request learns nothing of the owner's plan or usage.
        ...(owner && error.limit ? { limit: error.limit } : {}),
      },
      error.statusCode,
      error.retryAfterSeconds === undefined
        ? retryAfter(error.code)
        : { "retry-after": String(error.retryAfterSeconds) },
    );
  }
  if (error instanceof UnauthorizedError) {
    return jsonResponse({ ok: false, error: error.message, code: error.code }, error.statusCode);
  }
  // A client that closed its request is not a server fault, and nobody reads this answer.
  // guardRelayResponses logs it after all when the close was another request's.
  if (error instanceof ClientClosedRequest) return clientClosedResponse();
  // The server sends its own refusal of this request's body, and nobody reads this answer.
  if (error instanceof RefusedRequest) return errorBody("internal_error");
  const site = serverLogSite(error);
  console.error(
    "[sync-relay] unhandled error",
    site === undefined ? serverLogLine(error) : `${serverLogLine(error)} at ${site}`,
  );
  return errorBody("internal_error");
}

/** A busy answer no cache keeps. */
export function privateBusy(): Response {
  const response = errorBody("server_busy");
  response.headers.set("cache-control", "private, no-store");
  return response;
}

/** The status a request line shows when the client closed the request before its answer (nginx's 499). */
export const CLIENT_CLOSED_REQUEST = 499;

export function clientClosedResponse(): Response {
  return new Response(null, {
    status: CLIENT_CLOSED_REQUEST,
    headers: { "cache-control": "no-store" },
  });
}

export function invalidLinkCapability(): RelayError {
  return notFound();
}
