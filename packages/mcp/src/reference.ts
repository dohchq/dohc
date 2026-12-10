import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import {
  CLI_COMMANDS,
  DASH_RULE,
  GLOBAL_FLAGS,
  type CliCommandSpec,
  type CliFlag,
  type CliVerbSpec,
} from "@dohc/cli/args";
import { DatasetResult, type DatasetRequest } from "@dohc/cli/dataset";
import { ValidateResult, WorkspaceInfoResult } from "@dohc/cli/local";
import {
  OwnerAppPublicationResult,
  type OwnerAppPublicationRequest,
} from "@dohc/cli/app-publication";
import { OwnerAppResponsesResult, type OwnerAppResponsesRequest } from "@dohc/cli/app-responses";
import {
  CLI_JSON_SCHEMA_VERSION,
  cliResultSchemas,
  DECLARED_VERBS,
  DECLARED_WRITES,
  type DeclaredWrite,
  type CliVerb as CliSocketVerb,
} from "@dohc/cli/protocol";
import { distinct, mapNamed } from "@dohc/workspace-contracts/operation-declaration";
import { GUIDES } from "./guides";
import { createDohcMcpServer } from "./server";
import { DECLARED_TOOLS, DECLARED_WRITE_TOOLS } from "./tools";

export const REFERENCE_PATH = "docs/reference/cli-mcp-sdk.md";

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  additionalProperties?: JsonSchema | boolean;
  format?: string;
  pattern?: string;
}

type DatasetAction = DatasetRequest["action"];
type DatasetKind = DatasetResult["kind"];
type AppAction = OwnerAppPublicationRequest["action"];
type AppKind = OwnerAppPublicationResult["kind"];

// The result kinds the desktop answers each `dohc dataset` verb with
// (apps/desktop/src/ipc/datasetIpc.ts). A new action fails typecheck here.
export const DATASET_RESULTS: Record<DatasetAction, DatasetKind[]> = {
  list: ["list", "collections-refused"],
  describe: ["description"],
  types: ["types-written"],
  sql: ["sql"],
  trace: ["trace"],
  history: ["history"],
  historyRevision: ["history-revision"],
  prepareHistoryRestore: ["migration-prepared"],
  permissions: ["permissions"],
  setGrant: ["grant-updated"],
  setDefaults: ["grant-updated"],
  removeGrant: ["grant-updated"],
  lifecycle: ["lifecycle"],
  archive: ["lifecycle-updated"],
  restore: ["lifecycle-updated"],
  deletePreview: ["delete-preview"],
  delete: ["deleted"],
  pendingAttempts: ["pending-attempts"],
  reconcileAttempt: ["attempt-reconciled"],
  cancelAttempt: ["attempt-cancelled"],
  cancelInvoke: ["invoke-cancel-requested"],
  export: ["exported"],
  prepareRecovery: ["recovery-prepared"],
  claimRecovery: ["recovery-claimed"],
  discardRecovery: ["recovery-discarded"],
  upload: ["uploaded"],
  file: ["file"],
  createForm: ["form-created", "partial"],
  prepareRelationChoices: ["migration-prepared"],
  create: ["approved"],
  prepare: ["prepared"],
  approve: ["approved"],
  discard: ["discarded"],
  prepareMigration: ["migration-prepared"],
  askToApply: ["change-asked"],
  migrationPreviewPage: ["migration-preview-page"],
  prepareSchemaChange: ["migration-prepared"],
  approveMigration: ["migrated"],
  discardMigration: ["migration-discarded"],
  approval: ["approval"],
  confirmApproval: ["approval"],
  invoke: ["invoked", "refused"],
};

// `dohc app` verbs that publish apps, keyed by verb, with the result kinds
// apps/desktop/src/ipc/ownerAppPublicationIpc.ts and
// localOwnerAppPublication.ts answer with.
export const APP_RESULTS: Record<AppAction, AppKind[]> = {
  verifyFrontend: ["frontendVerified"],
  readiness: ["readiness"],
  createLink: ["linkCreated", "urlUnavailable"],
  personalFolder: ["personalFolder"],
  listLocal: ["localListed"],
  checkLocal: ["localChecked"],
  prepareLocal: ["prepared"],
  launchLocal: ["localLaunched"],
  stage: ["staged"],
  listStaged: ["stagedListed"],
  approveStaged: ["stagedApproved"],
  discardStaged: ["stagedDiscarded"],
  updateIsland: ["islandUpdate"],
  list: ["listed", "listUnavailable"],
  prepare: ["prepared"],
  approve: ["published"],
  cancel: ["cancelled"],
  withdraw: ["withdrawn", "withdrawalUnconfirmed"],
  revokeCollection: ["collectionRevoked", "withdrawalUnconfirmed"],
  reviewReactivation: ["prepared"],
};

// `dohc app` verbs that read link holders' responses, keyed by verb, with
// the response action each one sends.
export const APP_RESPONSE_RESULTS: Record<string, OwnerAppResponsesRequest["action"]> = {
  responses: "list",
  "undo-responses": "undo",
};

// The socket verb whose result each `dohc history` verb prints.
export const HISTORY_RESULTS: Record<string, CliSocketVerb> = {
  operation: "historyOperation",
  undo: "historyUndo",
  list: "moments",
  show: "moment",
  "agent-run-plan": "planUndoAgentRun",
  "undo-agent-run": "undoAgentRun",
};

export const VERSION_RESULTS: Record<string, CliSocketVerb> = {
  list: "versionList",
  compare: "versionCompare",
  conflicts: "versionConflicts",
  create: "versionCreate",
  switch: "versionSwitch",
  merge: "versionMerge",
  update: "versionUpdate",
  archive: "versionArchive",
  restore: "versionArchive",
  resolve: "versionResolve",
};

export const SYNC_RESULTS: Record<string, CliSocketVerb> = { stop: "stopSync" };
export const NOTICES_RESULTS: Record<string, CliSocketVerb> = { list: "notices" };
const WEBHOOK_RESULTS: Record<string, CliSocketVerb> = {
  list: "webhookList",
  ...declaredWriteSocketVerbs("webhook"),
};
const NOTES_RESULTS: Record<string, CliSocketVerb> = declaredWriteSocketVerbs("notes");
const UPDATE_RESULTS: Record<string, CliSocketVerb> = declaredWriteSocketVerbs("update");
const SHARE_RESULTS: Record<string, CliSocketVerb> = {
  copy: "shareCopy",
  agents: "shareAgents",
  disconnect: "shareDisconnect",
};
const MEMBERS_RESULTS: Record<string, CliSocketVerb> = {
  list: "members",
  invite: "members",
  remove: "members",
  level: "members",
  admin: "members",
  member: "members",
  "let-back-in": "members",
  link: "members",
  end: "members",
  group: "members",
  folder: "members",
  "remove-folder-marker": "members",
};

export const ACCESS_RESULTS: Record<string, CliSocketVerb> = {
  refresh: "accessRefresh",
  object: "accessObject",
  sharing: "accessSharing",
};

const ACCESS_NOTES = [
  "The object and sharing verbs return only the allowlisted AccessAnswer fields shown below, with at most 100 rows per page. They never return credentials, bearer URLs, invitation URLs, share codes, or link URLs.",
  "Share queries use the current observation. Use `dohc access refresh` to request fresh Sharing inventories through the same paced owner as opening Sharing. Its `status` is `requested`, `joined`, `paced`, or `unavailable`. Unavailable answers include `reason`: `signed-out` or `unreadable`. Requested and joined wait for started or existing attempts to settle, without promising success. Within a minute of the workspace's last check, it waits for the next one. Paced means only shares with you follow the existing refresh schedule. Read `dohc access sharing` afterward to inspect observations. `freshness` is `fresh`, `stale`, or `unknown`; `checkedAtMs` is the observation timestamp in milliseconds, or null when unknown. `coverage` names the observed scope and whether it is complete. Its `observation` is `interval`: pages do not form an atomic snapshot. `nextCursor` continues the answer, or is null at the end.",
  "`unknownReason` is null when coverage is known. When visibility is `hidden` or `missing`, it is null because visibility states why the answer is unavailable. Every other answer with `coverage.kind` set to `unavailable` requires one reason. Its closed values are `signed-out`, `not-synced`, `other-account`, `other-server`, `not-listed-yet`, `changed`, and `unreadable`. Reasons describe only this device's records and account. They contain no account identity, email, server URL, share id, or path.",
  "Queries use only the CLI's registered workspace, with no workspace enumeration. The granted lane contains that workspace owner's grants; the received lane contains the signed-in account's received shares. A received object's answer shows only the recipient's own grant.",
  "Collection answers report current access and capabilities, not share grants.",
].join("\n\n");

export const ACCOUNT_RESULTS: Record<string, CliSocketVerb> = {
  deletePreview: "accountDeletePreview",
  delete: "accountDelete",
};

export const DIRECT_RESULTS: Record<string, CliSocketVerb> = {
  list: "directList",
  read: "directRead",
  send: "directSend",
  attachment: "directAttachment",
  "mark-read": "directMarkRead",
  block: "directBlock",
};

const DOCUMENT_RESULTS: Record<string, CliSocketVerb> = {
  read: "documentRead",
  held: "documentHeld",
  "held-change": "heldNoteChange",
  edit: "documentEdit",
  create: "documentCreate",
  "set-fields": "collectionSetFields",
  chats: "fileChats",
  comment: "fileChatStart",
  "kept-edits": "liveKeptEdits",
  "save-recovery-copy": "saveRecoveryCopy",
  "retry-kept-edits": "retryKeptEdits",
  "stop-again": "stopAgain",
  "keep-outside-change": "keepOutsideChange",
  live: "liveDocuments",
  stop: "liveStop",
  "outside-changes": "outsideChanges",
  ...declaredWriteSocketVerbs("document"),
};

const COLLECTION_RESULTS: Record<string, CliSocketVerb> = {
  query: "collectionQuery",
  "read-record": "collectionRecord",
  "create-record": "collectionCreateRecord",
};

const LOCAL_RESULTS: Record<string, z.ZodType> = {
  "collection validate": ValidateResult,
  "automation validate": ValidateResult,
  "workspace info": WorkspaceInfoResult,
};

// The socket verb whose result each `dohc automation` verb prints.
export const AUTOMATION_RESULTS: Record<string, CliSocketVerb> = {
  list: "automationList",
  switch: "automationSwitch",
  buttons: "automationButtons",
  runs: "automationRuns",
  run: "automationRun",
  retry: "automationRetry",
  press: "automationPress",
  host: "automationHost",
  ...declaredWriteSocketVerbs("automation"),
};

// Command lines for every `dohc chat` verb. reference.test.ts parses each one
// and requires every flag the verb declares to appear in its examples.
export const CHAT_EXAMPLES: Record<string, string[][]> = {
  links: [["chat", "links", "general", "--cursor", "sealed"]],
  "file-mentions": [
    ["chat", "file-mentions", "--subject", '{"path":"notes/plan.md"}', "--cursor", "sealed"],
  ],
  groups: [["chat", "groups"]],
  link: [
    ["chat", "link", "--group", "#trip"],
    ["chat", "link", "--thread", "th_1"],
    ["chat", "link", "--message", "msg_1"],
    ["chat", "link", "--path", "plans/trip.md"],
  ],
  "create-group": [
    ["chat", "create-group", "needs-ice", "--purpose", "Questions for Ice", "--type", "posts"],
    ["chat", "create-group", "board", "--level", "none"],
  ],
  threads: [["chat", "threads", "general"]],
  watch: [
    [
      "chat",
      "watch",
      "--once",
      "--cursor",
      "cursor",
      "--group",
      "general",
      "--thread",
      "th_1",
      "--timeout",
      "25",
    ],
  ],
  inbox: [["chat", "inbox"]],
  show: [
    ["chat", "show", "th_1", "--peek"],
    ["chat", "show", "general", "--before", "1730000000000:posts:th_1", "--limit", "20"],
  ],
  post: [
    [
      "chat",
      "post",
      "general",
      "--title",
      "Plan",
      "--attach",
      "notes.md",
      "--needs-decision",
      "--option",
      "Yes",
      "--option",
      "No",
      "--as-agent",
      "--agent",
      "Scout",
      "Ship",
      "it?",
    ],
    [
      "chat",
      "post",
      "general",
      "--as-agent",
      "--work",
      "working",
      "--link",
      "https://example.com/threads/7",
      "Fixing",
      "the",
      "login",
      "redirect",
    ],
  ],
  reply: [
    [
      "chat",
      "reply",
      "th_1",
      "--to",
      "msg_1",
      "--attach",
      "notes.md",
      "--needs-decision",
      "--option",
      "A",
      "Which?",
    ],
    [
      "chat",
      "reply",
      "th_1",
      "--resolve",
      "msg_2",
      "--choose",
      "Yes",
      "--as-agent",
      "--agent",
      "Scout",
      "Done",
    ],
    [
      "chat",
      "reply",
      "th_1",
      "--as-agent",
      "--work",
      "done",
      "--link",
      "https://example.com/pull/7",
      "Opened",
      "a",
      "pull",
      "request",
    ],
  ],
  retry: [["chat", "retry", "th_1"]],
  react: [["chat", "react", "msg_1", "👍"]],
  delete: [["chat", "delete", "msg_1"]],
  grep: [
    [
      "chat",
      "grep",
      "--group",
      "general",
      "--thread",
      "th_1",
      "--from",
      "agent",
      "--since",
      "7d",
      "-i",
      "-l",
      "-C",
      "2",
      "--limit",
      "10",
      "--regex",
      "launch",
    ],
  ],
  export: [
    ["chat", "export", "--all", "--out", "exports"],
    ["chat", "export", "--group", "general", "--out", "exports"],
    ["chat", "export", "--thread", "th_1", "--out", "exports"],
  ],
};

// What each MCP tool returns. A CLI verb means the tool passes on that
// verb's result schema; a string is written from the tool in tools.ts.
export const MCP_RETURNS: Record<string, { cli: CliSocketVerb } | string> = distinct(
  distinct(
    mapNamed(DECLARED_TOOLS, ({ cli }) => ({ cli: cli.verb })),
    mapNamed(DECLARED_WRITE_TOOLS, ({ socket }) => ({ cli: socket.verb })),
  ),
  {
    dohc_link: { cli: "link" },
    dohc_read_share_copy: { cli: "shareCopy" },
    dohc_members: { cli: "members" },
    dohc_list_link_agents: { cli: "shareAgents" },
    dohc_disconnect_link_agent: { cli: "shareDisconnect" },
    dohc_dataset: "what that verb returns, listed under [`dohc dataset`](#dohc-dataset).",
    dohc_collection_access:
      "what that verb returns, listed under [`dohc dataset`](#dohc-dataset). The relay accepts it from an Admin alone.",
    dohc_publish_app:
      "the requested action's result, listed under [`dohc app`](#dohc-app). Only `createLink` returns a bearer link `url` once, in `linkCreated`. `urlUnavailable` includes `grantId` so the owner can end it in dohc. Shared approval returns `published` with `appQuery` (`?app=<publicationId>`), never the link URL. An app for members returns no `appQuery`. Append `appQuery` before the fragment of any link URL, including one returned by `createLink`. Keep the link secret yourself.",
    dohc_list_workspaces: "`{ workspaces: { workspaceId, rootPath, kind, remote? }[] }`",
    dohc_stop_workspace_sync: { cli: "stopSync" },
    dohc_workspace_status:
      '`{ role, synced, scope, cloudConnected, credentialStatus, sync?, collectionsWaiting?, keptEdits?, pendingShare?, pendingShareWhileOpen?, heldFiles?, syncFailure?, workspaceId?, serverUrl?, syncPause? }`. `role` is `"owner"`, `"joined"`, or `"shared-view"` (independent of the workspace folder name). `scope` is `"local"` or `"cloud"`. When dohc Desktop answers for a cloud-synced owner workspace, `sync` reports `{ state, pendingChangeCount, lastSyncedAtMs, conflictCount, caughtUp, updateRequired? }`: `state` is `"synced"`, `"syncing"`, `"local-changes"`, `"conflict"`, `"sync-failed"`, `"not-connected"`, `"account-unconfirmed"`, `"sign-in-expired"`, `"update-required"`, or `"not-running"` (when no sync engine is attached); `caughtUp` is `true` only when a sync pass has completed in this session (`lastSyncedAtMs` is non-null) with zero recorded pending changes and no failure or pause. When on-disk credentials are encrypted by Desktop safeStorage and Desktop answers live `sync`, `credentialStatus` is `"desktop-managed"` (or `"missing"` / `"account-mismatch"` / `"invalid"` if Desktop reports a sign-in problem) and `cloudConnected` reflects Desktop\'s live state. `collectionsWaiting` is `true` while Collection updates wait for a sync that has not finished. Files and documents still save. To continue offline, stop sync. `keptEdits` lists `{ path, reason, incident, recovery, saveOnly?: true }` for each live document whose edits the server refused. Pass them to dohc_save_recovery_copy, dohc_retry_kept_edits or dohc_stop_again. When saveOnly is true, save a recovery copy instead. If recovery is unreadable, retry reads the edits again. `pendingShare` lists the paths of shared notes whose edits wait on this computer for the server; each file holds older text until the server accepts them, and dohc_read_document returns the current text. `pendingShareWhileOpen` lists the paths of new notes shared by a link or with a person, which the server has no file for yet; each file is current here and reaches the server once its editor in dohc is left. A share made on another computer counts after dohc next lists the shares of this workspace. A shared view has none of `sync`, `keptEdits`, `pendingShare`, `pendingShareWhileOpen`, `syncFailure`, or `syncPause`. In a shared view, `heldFiles` is `{ count, files, message }` while dohc holds shared files back. Each of `files` is `{ path, reason, owner? }`, where `reason` is `local-collision` (a file from this computer is in the way) or `spelling-collision` (this disk treats two shared names as one). `message` says what the person must do. After a `local-collision` file moves, refreshing the shared view in dohc brings the shared file in. Only the person who shared the files can fix a `spelling-collision`. `syncFailure` is `{ code, message, detail }` while sync is failing. `code` is stable, such as `server-unreachable` or `conflict-wait-limit`. `message` says what happened and what to do. `detail` is the raw error to report. Live fields are absent when the dohc app cannot answer.',
    dohc_list_changes: { cli: "moments" },
    dohc_read_change: { cli: "moment" },
    dohc_read_operation: { cli: "historyOperation" },
    dohc_undo_operation: { cli: "historyUndo" },
    dohc_list_versions: { cli: "versionList" },
    dohc_compare_version: { cli: "versionCompare" },
    dohc_list_version_conflicts: { cli: "versionConflicts" },
    dohc_create_version: { cli: "versionCreate" },
    dohc_switch_version: { cli: "versionSwitch" },
    dohc_merge_version: { cli: "versionMerge" },
    dohc_update_version: { cli: "versionUpdate" },
    dohc_archive_version: { cli: "versionArchive" },
    dohc_resolve_version_conflict: { cli: "versionResolve" },
    dohc_list_files: "`{ ok: true, root, entries: { path, kind, bytes?, mediaType? }[] }`",
    dohc_read_file:
      "`{ ok: true, path, mediaType, encoding, bytes, offsetBytes, sha256, truncated, content, warning? }`. `warning` is present when the file is a shared note whose edits wait for the server, so the file holds older text than the note. `content` is always the file's bytes. No `warning` does not mean the file is current: it is left out when the dohc app does not answer within 50 ms.",
    dohc_list_kept_copies: { cli: "keptCopies" },
    dohc_list_notices: { cli: "notices" },
    dohc_save_kept_copy: { cli: "saveKeptCopy" },
    dohc_discard_protected_copy: { cli: "discardProtectedCopy" },
    dohc_save_recovery_copy: { cli: "saveRecoveryCopy" },
    dohc_retry_kept_edits: { cli: "retryKeptEdits" },
    dohc_stop_again: { cli: "stopAgain" },
    dohc_keep_outside_change: { cli: "keepOutsideChange" },
    dohc_list_live_documents: { cli: "liveDocuments" },
    dohc_stop_live_editing: { cli: "liveStop" },
    dohc_list_retained_copies: { cli: "retainedCopies" },
    dohc_delete_retained_copies: { cli: "deleteRetainedCopies" },
    dohc_read_document: { cli: "documentRead" },
    dohc_read_held_change: { cli: "documentHeld" },
    dohc_edit_document: { cli: "documentEdit" },
    dohc_create_document: { cli: "documentCreate" },
    dohc_held_note_change: { cli: "heldNoteChange" },
    dohc_search_files:
      "`{ ok: true, query, root, mode, matches: { type, path, mediaType?, line?, column?, preview }[], matchCount, limitHit, skipped: { path, reason }[] }`",
    dohc_write_file:
      "`{ ok: true, path, bytes, sha256 }`. Uses the desktop `fileWrite` verb. On failure: `{ ok: false, reason, written?, path?, currentSha256? }`. `written` lists published files in a partial batch.",
    dohc_create_directory:
      "`{ ok: true, path }`, or `{ ok: true, path, unchanged: true }` when the folder exists.",
    dohc_duplicate_file: { cli: "fileDuplicate" },
    dohc_move_path:
      "`{ ok: true, operationId, fromPath, toPath, withoutHistory?, replaced? }`. Uses the desktop `fileMove` verb. `withoutHistory` lists moved files with no History row: oversized files or non-UTF-8 text that History cannot keep as binary. `replaced` describes the old destination separately: `{ path, trashed, trashPath?, withoutHistory }`. `trashed` is true when the system trash took it; otherwise `trashPath` names its workspace trash entry. `replaced.withoutHistory` lists replaced files without History copies; other replaced files can be restored in History. On failure: `{ ok: false, reason, path?, deleted?, withoutHistory?, replaced? }`. The reason reports rollback's outcome. `withoutHistory` names moved files without History rows after rollback. `replaced` reports any old destination files retained in the workspace trash. `deleted` lists files History records as deleted after the failed move. They stay in the workspace's .dohc/local/trash.",
    dohc_delete_path:
      "`{ ok: true, operationId, undo, path, trashed, trashPath?, withoutHistory? }`. Uses the desktop `fileDelete` verb. `trashed` is true when the system trash took the entry; otherwise `trashPath` names its workspace trash entry. `withoutHistory` lists files deleted without History rows: oversized files or non-UTF-8 text that History cannot keep as binary. On failure: `{ ok: false, reason, deleted?, path?, withoutHistory? }`. `deleted` lists files History recorded as deleted before it refused `path`. `withoutHistory` names files already removed without History rows. The reason names their workspace trash location.",
    dohc_detect_apps:
      "`{ ok: true, apps: { root, title, kind, confidence, entry?, packageManager?, scripts, configuredPreviewMode?, buildOutputs, configPath?, diagnostics }[], count, detector }`",
    dohc_create_app:
      "`{ ok: true, appRoot, files }`, or `{ ok: false, reason, written?, path?, currentSha256? }`. `written` lists files published before the first failure.",
    dohc_test_app:
      "`{ ok, app, checks: { name, ok, message?, path? }[] }`. `ok` is true when every check passes.",
    dohc_import_data: "`{ ok: true, path, tableName, rowCount }`",
    dohc_query_database: "`{ ok: true, rows }`, with at most 1,000 rows.",
    dohc_list_file_chats: { cli: "fileChats" },
    dohc_wait_for_messages: { cli: "watch" },
    dohc_read_chat: { cli: "chat" },
    dohc_list_groups: { cli: "groupsFull" },
    dohc_create_group: "`{ ok: true, group: { id, name, slug, kind, purpose? } }`",
    dohc_start_group_chat:
      "`{ ok: true, group: { id, slug, kind }, threadId, messageId, title, warning? }`",
    dohc_start_file_chat: { cli: "fileChatStart" },
    dohc_reply_to_chat:
      "`{ ok: true, threadId, messageId, parentMessageId?, resolvedMessageId?, warning? }`, or `{ ok: true, threadId, nothingToReport: true }`",
    dohc_query_collection: { cli: "collectionQuery" },
    dohc_read_record: { cli: "collectionRecord" },
    dohc_set_record_fields: { cli: "collectionSetFields" },
    dohc_create_record: { cli: "collectionCreateRecord" },
    dohc_list_automations: { cli: "automationList" },
    dohc_switch_automation: { cli: "automationSwitch" },
    dohc_list_automation_runs: { cli: "automationRuns" },
    dohc_read_automation_run: { cli: "automationRun" },
    dohc_retry_automation_run: { cli: "automationRetry" },
    dohc_press_button: { cli: "automationPress" },
    dohc_inspect_buttons: { cli: "automationButtons" },
    dohc_read_automation_host: { cli: "automationHost" },
    dohc_list_incoming_webhooks: { cli: "webhookList" },
  } as const,
);

// One request per operation an app page can send over its app channel. The
// fields are the example's keys, and reference.test.ts sends each example
// through the real broker (packages/app-browser/src/broker.ts).
export const APP_CHANNEL_REQUESTS: {
  example: Record<string, unknown>;
  does: string;
  returns: string;
}[] = [
  {
    example: { op: "backend.invoke", operation: "listOrders", input: {}, idempotencyKey: "read-1" },
    does: "Calls one operation the app's publication exposes, by name. Reads use it too, with a new `idempotencyKey` for each call. Retry an uncertain write with the same `input` and `idempotencyKey`.",
    returns:
      "`{ result, revision, replayed }`. A refusal from the operation arrives as status 409 with `error: { code, message }`.",
  },
  {
    example: {
      op: "backend.upload",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: new Uint8Array([37, 80, 68, 70]).buffer,
      idempotencyKey: "upload-1",
    },
    does: "Uploads one file, at most 20 MiB, as a transferred `ArrayBuffer` for a later operation to attach.",
    returns: "`{ file, replayed }`",
  },
  {
    example: {
      op: "backend.file",
      fileId: "file_0123456789abcdef",
      operation: "readReceipt",
      input: {},
    },
    does: "Reads an uploaded file through an exposed read operation.",
    returns: "`{ file, bytes }` (`bytes` is a transferred `ArrayBuffer`)",
  },
  {
    example: { op: "backend.attempt", operation: "register", request: { action: "get" } },
    does: 'Saves, reads, or clears one unconfirmed submission for an operation, so the page can retry it after a reload. `request` is `{ action: "get" }`, `{ action: "save", idempotencyKey, input }`, or `{ action: "clear", token }`.',
    returns: "`{ attempt: { token, idempotencyKey, input } | null }`",
  },
  {
    example: { op: "collection.list", limit: 50 },
    does: "Lists records of the document Collection a published app binds to, at most 100 at a time. Add `afterPath` to read the next page. Only a published app opened from a share link can send it.",
    returns: "`{ records: { path, recordId, fields }[], nextPath }`",
  },
  {
    example: { op: "collection.create", fields: { title: "Tokyo" }, idempotencyKey: "vote-1" },
    does: "Adds a record to that Collection. Only a published app opened from a share link can send it.",
    returns: '`{ kind: "accepted", acceptanceId, acceptedAtMs, momentId, objectId, path }`',
  },
  {
    example: {
      op: "host.openCollection",
      table: "00000000-0000-4000-8000-000000000001",
      history: true,
    },
    does: "Asks the desktop to show a table beside the app after a click or key press. Use a stable table ID used by an approved operation. Include `dataset` to select a binding. Include `history: true` to ask for History, or `record` with a record's ID, as text or a safe integer, to open that record for editing. A request with both answers `false`.",
    returns: "`true` if the desktop accepts the request, or `false` if it refuses.",
  },
];

function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  return z.toJSONSchema(schema, { io, unrepresentable: "any" }) as JsonSchema;
}

function branches(schema: JsonSchema): JsonSchema[] | undefined {
  return schema.oneOf ?? schema.anyOf;
}

function typeText(schema: JsonSchema): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  const union = branches(schema);
  if (union) return union.map(typeText).join(" | ");
  const type = Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type;
  switch (type) {
    case "string":
      if (schema.format === "uuid") return "UUID";
      if (schema.pattern === "^[a-f0-9]{64}$") return "SHA-256 hex";
      return "string";
    case "array": {
      const item = schema.items ? typeText(schema.items) : "any JSON";
      return item.includes(" ") ? `(${item})[]` : `${item}[]`;
    }
    case "object":
      if (schema.properties) {
        const required = new Set(schema.required ?? []);
        const fields = Object.entries(schema.properties).map(
          ([key, value]) => `${key}${required.has(key) ? "" : "?"}: ${typeText(value)}`,
        );
        return `{ ${fields.join(", ")} }`;
      }
      if (typeof schema.additionalProperties === "object") {
        return `{ [key: string]: ${typeText(schema.additionalProperties)} }`;
      }
      return "object";
    case undefined:
      return "any JSON";
    default:
      return type;
  }
}

function argumentList(
  schema: JsonSchema,
  omit: readonly string[] = [],
  alsoRequired: readonly string[] = [],
): string {
  const required = new Set([...(schema.required ?? []), ...alsoRequired]);
  const entries = Object.entries(schema.properties ?? {}).filter(([key]) => !omit.includes(key));
  if (entries.length === 0) return "No arguments.";
  return entries
    .map(
      ([key, value]) =>
        `- \`${key}\`: \`${typeText(value)}\`${required.has(key) ? ". Required." : ""}`,
    )
    .join("\n");
}

function isObjectLike(schema: JsonSchema): boolean {
  if (schema.properties) return true;
  if (schema.type === "array" && schema.items) return isObjectLike(schema.items);
  return branches(schema)?.some(isObjectLike) ?? false;
}

// Keys only, one level of nesting deep: enough to find a field, short enough
// to read.
function shapeText(schema: JsonSchema, depth = 1): string {
  const union = branches(schema);
  if (union) return union.map((branch) => shapeText(branch, depth)).join(" | ");
  if (schema.type === "array" && schema.items) {
    const item = shapeText(schema.items, depth);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  if (schema.type === "null") return "null";
  if (!schema.properties) return typeText(schema);
  const required = new Set(schema.required ?? []);
  const discriminators = ["ok", "kind", "action"];
  const entries = Object.entries(schema.properties).sort(
    ([left], [right]) =>
      Number(discriminators.includes(right)) - Number(discriminators.includes(left)),
  );
  const fields = entries.map(([key, value]) => {
    const name = `${key}${required.has(key) ? "" : "?"}`;
    if (value.const !== undefined) return `${name}: ${JSON.stringify(value.const)}`;
    if (depth > 0 && isObjectLike(value)) return `${name}: ${shapeText(value, depth - 1)}`;
    return name;
  });
  return `{ ${fields.join(", ")} }`;
}

function kindBranch(union: JsonSchema, key: string, value: string): JsonSchema {
  const found = branches(union)?.find((branch) => branch.properties?.[key]?.const === value);
  if (!found) throw new Error(`No result branch has ${key} ${value}.`);
  return found;
}

function returnsLine(shapes: string[]): string {
  return `Returns ${shapes.map((shape) => `\`${shape}\``).join(" or ")}.`;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

async function listTools(
  shareAccess?: ShareAccess,
): Promise<{ tools: ListedTool[]; version: string }> {
  const server = createDohcMcpServer({
    root: "/workspace",
    home: "/home",
    ...(shareAccess ? { shareAccess } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "dohc-reference", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as JsonSchema,
      })),
      version: client.getServerVersion()?.version ?? "unknown",
    };
  } finally {
    await client.close();
    await server.close();
  }
}

export async function mcpToolNames(shareAccess?: ShareAccess): Promise<string[]> {
  return (await listTools(shareAccess)).tools.map((tool) => tool.name);
}

// Why a shared view does not offer a tool that reads. Every other tool it
// does not offer changes the workspace.
const NOT_SHARED_READS: Record<string, string> = {
  dohc_check_for_update:
    "Updates the dohc app on this computer. Shared profiles do not offer this tool.",
  dohc_download_update:
    "Updates the dohc app on this computer. Shared profiles do not offer this tool.",
  dohc_restart_to_update:
    "Updates the dohc app on this computer. Shared profiles do not offer this tool.",
  dohc_wait_for_messages:
    "The agent inbox belongs to the owning workspace. Shared profiles do not offer this read.",
  dohc_read_operation:
    "Operation reads require the owning workspace. Shared profiles do not offer this read.",
  dohc_read_share_copy:
    "The code and invite link belong to the owner's sharing. Shared profiles do not offer this read.",
  dohc_list_link_agents:
    "A link's agents belong to the owner's sharing. Shared profiles do not offer this read.",
  dohc_members:
    "Members belong to the original workspace and its owner. Shared profiles do not offer this tool.",
  dohc_list_live_documents:
    "Live editing belongs to the owner's sharing. Shared profiles do not offer this read.",
  dohc_list_automation_runs:
    "A shared view keeps no automation runs, so it does not offer this tool.",
  dohc_read_automation_run:
    "A shared view keeps no automation runs, so it does not offer this tool.",
  dohc_list_retained_copies:
    "A shared view keeps no old file copies, so it does not offer this tool.",
  dohc_list_versions: "A shared view keeps no versions of its own, so it does not offer this tool.",
  dohc_compare_version:
    "A shared view keeps no versions of its own, so it does not offer this tool.",
  dohc_list_version_conflicts:
    "A shared view keeps no versions of its own, so it does not offer this tool.",
  dohc_read_held_change: "A shared view holds no saves of its own, so it does not offer this tool.",
  dohc_list_outside_changes:
    "The owning workspace holds outside changes. Shared profiles do not offer this read.",
  dohc_search_workspace:
    "Workspace search runs only on the owning workspace. Shared profiles do not offer this read.",
  dohc_plan_agent_run_undo:
    "Only the original workspace plans an agent run undo. Shared profiles do not offer this read.",
  dohc_inbox_list:
    "The workspace Inbox belongs to the owning workspace. Shared profiles do not offer this read.",
  dohc_read_drawing:
    "Only the original workspace opens drawings live. Shared profiles do not offer this read.",
  dohc_read_automation_host:
    "Only the owner's own agents set up the workspace. Shared profiles do not offer this read.",
  dohc_list_incoming_webhooks:
    "Only the owner's own agents set up the workspace. Shared profiles do not offer this read.",
};

export const MCP_TOOL_GROUPS: readonly {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly tools: readonly string[];
}[] = [
  {
    id: "core-building",
    title: "Core everyday building",
    summary:
      "Start here for everyday apps, documents, Collections, SQLite imports, and workspace discovery.",
    tools: [
      "dohc_list_workspaces",
      "dohc_workspace_status",
      "dohc_search_workspace",
      "dohc_read_document",
      "dohc_create_document",
      "dohc_edit_document",
      "dohc_read_drawing",
      "dohc_create_drawing",
      "dohc_edit_drawing",
      "dohc_query_collection",
      "dohc_read_record",
      "dohc_create_record",
      "dohc_set_record_fields",
      "dohc_dataset",
      "dohc_detect_apps",
      "dohc_create_app",
      "dohc_test_app",
      "dohc_publish_app",
      "dohc_import_data",
      "dohc_query_database",
      "dohc_list_notices",
      "dohc_inbox_list",
      "dohc_inbox_add",
      "dohc_inbox_archive",
      "dohc_inbox_move",
    ],
  },
  {
    id: "files-and-links",
    title: "Workspace files and links",
    summary: "Read, write, search, organize ordinary workspace files, and inspect document links.",
    tools: [
      "dohc_list_files",
      "dohc_read_file",
      "dohc_search_files",
      "dohc_write_file",
      "dohc_create_directory",
      "dohc_duplicate_file",
      "dohc_move_path",
      "dohc_delete_path",
      "dohc_link",
      "dohc_links_connections",
      "dohc_links_edges",
      "dohc_links_in",
      "dohc_links_resolve",
    ],
  },
  {
    id: "chat-and-groups",
    title: "Chat and Groups",
    summary:
      "Read Groups and threads, post updates or polls, comment on files, and watch for replies.",
    tools: [
      "dohc_list_groups",
      "dohc_create_group",
      "dohc_read_chat",
      "dohc_start_group_chat",
      "dohc_reply_to_chat",
      "dohc_list_file_chats",
      "dohc_start_file_chat",
      "dohc_wait_for_messages",
      "dohc_retry_chat_run",
      "dohc_chat_links",
      "dohc_chat_file_mentions",
    ],
  },
  {
    id: "automations-and-buttons",
    title: "Automations and Buttons",
    summary:
      "Inspect Collection automations, toggle them, press Button fields, check run logs, move automations to the server, and create and manage incoming webhooks.",
    tools: [
      "dohc_list_automations",
      "dohc_switch_automation",
      "dohc_inspect_buttons",
      "dohc_press_button",
      "dohc_list_automation_runs",
      "dohc_read_automation_run",
      "dohc_retry_automation_run",
      "dohc_apply_automation_change",
      "dohc_read_automation_host",
      "dohc_use_server_for_automations",
      "dohc_list_incoming_webhooks",
      "dohc_create_incoming_webhook",
      "dohc_update_incoming_webhook",
      "dohc_rotate_incoming_webhook",
      "dohc_delete_incoming_webhook",
    ],
  },
  {
    id: "versions-and-history",
    title: "Versions and History",
    summary:
      "Work in parallel workspace Versions, resolve merge conflicts, and inspect or undo History.",
    tools: [
      "dohc_list_versions",
      "dohc_create_version",
      "dohc_switch_version",
      "dohc_compare_version",
      "dohc_merge_version",
      "dohc_update_version",
      "dohc_archive_version",
      "dohc_list_version_conflicts",
      "dohc_resolve_version_conflict",
      "dohc_list_changes",
      "dohc_read_change",
      "dohc_read_operation",
      "dohc_undo_operation",
      "dohc_plan_agent_run_undo",
    ],
  },
  {
    id: "sharing-and-agents",
    title: "Sharing and connected agents",
    summary:
      "Inspect owned share codes, manage agents connected through a share link, manage the workspace's members, and share and review Member apps.",
    tools: [
      "dohc_read_share_copy",
      "dohc_list_link_agents",
      "dohc_disconnect_link_agent",
      "dohc_members",
      "dohc_collection_access",
      "dohc_list_member_apps",
      "dohc_inspect_member_app",
      "dohc_read_member_app_source",
      "dohc_share_member_app",
      "dohc_fork_member_app",
      "dohc_promote_member_app",
      "dohc_withdraw_member_app",
      "dohc_set_member_app_sharing",
    ],
  },
  {
    id: "sync-and-recovery",
    title: "Internal sync, live-document, and recovery",
    summary:
      "Operational tools for pausing sync, managing live-editing sessions, held changes, outside edits, and retained/kept copies. Ordinary building rarely needs these.",
    tools: [
      "dohc_stop_workspace_sync",
      "dohc_list_live_documents",
      "dohc_stop_live_editing",
      "dohc_resume_live_editing",
      "dohc_read_held_change",
      "dohc_held_note_change",
      "dohc_save_recovery_copy",
      "dohc_retry_kept_edits",
      "dohc_stop_again",
      "dohc_list_outside_changes",
      "dohc_keep_outside_change",
      "dohc_list_kept_copies",
      "dohc_save_kept_copy",
      "dohc_restore_protected_copy",
      "dohc_discard_protected_copy",
      "dohc_list_retained_copies",
      "dohc_delete_retained_copies",
    ],
  },
  {
    id: "app-updates",
    title: "dohc app updates",
    summary:
      "Check for, download, and restart into a dohc desktop update on the owner's computer, as the title bar's update button does.",
    tools: ["dohc_check_for_update", "dohc_download_update", "dohc_restart_to_update"],
  },
];

async function mcpSection(): Promise<{ text: string; version: string }> {
  const { tools, version } = await listTools();
  const sharedTools = (await listTools("view")).tools;
  const commentTools = (await listTools("comment")).tools;
  const editableTools = (await listTools("edit")).tools;
  const owned = new Set(tools.map((tool) => tool.name));
  const shared = new Set(sharedTools.map((tool) => tool.name));
  const allTools = new Map(
    [...tools, ...sharedTools, ...commentTools, ...editableTools].map((tool) => [tool.name, tool]),
  );
  const groupedNames = MCP_TOOL_GROUPS.flatMap((group) => group.tools);
  const seen = new Set<string>();
  for (const name of groupedNames) {
    if (seen.has(name)) throw new Error(`MCP_TOOL_GROUPS lists ${name} twice.`);
    if (!allTools.has(name)) throw new Error(`MCP_TOOL_GROUPS names unknown tool ${name}.`);
    seen.add(name);
  }
  const missing = [...allTools.keys()].filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new Error(`MCP_TOOL_GROUPS is missing tools: ${missing.join(", ")}.`);
  }

  const indexTable = [
    "New to building in dohc with an agent? Start with [Build with agents](../how-to/build-with-agents.md) and the public agent skill at [`skills/dohc/SKILL.md`](../../skills/dohc/SKILL.md). The table below separates everyday building tools from internal sync and recovery tools.",
    "",
    `When an agent connects, the server sends short instructions and serves the skill and its references as resources: ${Object.keys(
      GUIDES,
    )
      .map((name) => `\`dohc://guides/${name}\``)
      .join(
        ", ",
      )}. \`dohc://workspace/info\` returns \`{ workspaceId, name, rootPath, shareAccess }\` for the served folder. Every tool carries the MCP hints \`readOnlyHint\`, \`destructiveHint\`, \`idempotentHint\`, and \`openWorldHint\`. A tool that can both read and change data is marked as one that changes it.`,
    "",
    "| Category | Tools |",
    "| --- | --- |",
    ...MCP_TOOL_GROUPS.map(
      (group) =>
        `| **${group.title}** | ${group.tools.map((name) => `[\`${name}\`](#${name})`).join(", ")} |`,
    ),
  ].join("\n");

  const renderTool = (tool: ListedTool) => {
    const shareLevels = (
      [
        ["view", sharedTools],
        ["comment", commentTools],
        ["edit", editableTools],
      ] as const
    )
      .filter(([, registered]) => registered.some((entry) => entry.name === tool.name))
      .map(([access]) => access);
    const returns = MCP_RETURNS[tool.name];
    if (returns === undefined) throw new Error(`MCP_RETURNS has no entry for ${tool.name}.`);
    const returnsText =
      typeof returns === "string"
        ? `Returns ${returns.replace(/\.?$/, ".")}`
        : returnsLine([shapeText(jsonSchema(cliResultSchemas[returns.cli], "output"))]);
    const args =
      tool.name === "dohc_dataset"
        ? "- `request`: the JSON object of one [`dohc dataset`](#dohc-dataset) verb, with the verb's name as `action`. Required."
        : argumentList(tool.inputSchema);
    return [
      `### \`${tool.name}\``,
      tool.description ?? "",
      !owned.has(tool.name)
        ? `Available only in a shared workspace with ${shareLevels.join(" or ")} access.`
        : shared.has(tool.name)
          ? ""
          : (NOT_SHARED_READS[tool.name] ??
            "Changes the workspace, so a shared view does not offer it."),
      args,
      returnsText,
    ]
      .filter(Boolean)
      .join("\n\n");
  };

  const sections = MCP_TOOL_GROUPS.map((group) =>
    [
      `---\n\n**${group.title}.** ${group.summary}`,
      ...group.tools.map((name) => renderTool(allTools.get(name)!)),
    ].join("\n\n"),
  );

  return { text: [indexTable, ...sections].join("\n\n"), version };
}

function resultShapes(results: JsonSchema, key: string, values: readonly string[]): string[] {
  return values.map((value) => shapeText(kindBranch(results, key, value)));
}

function checkCovered(
  command: string,
  verbs: readonly string[],
  documented: readonly string[],
): void {
  const missing = verbs.filter(
    (verb) => !documented.includes(verb) && !Object.hasOwn(LOCAL_RESULTS, `${command} ${verb}`),
  );
  const extra = documented.filter((verb) => !verbs.includes(verb));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `dohc ${command}: no result for ${missing.join(", ") || "none"}; no verb for ${extra.join(", ") || "none"}.`,
    );
  }
}

function flagList(flags: readonly CliFlag[]): string {
  return flags
    .map((flag) => `- \`${flag.value ? `${flag.name} <${flag.value}>` : flag.name}\`: ${flag.text}`)
    .join("\n");
}

function shellBlock(line: string): string {
  return "```sh\n" + line + "\n```";
}

// The socket verb of each declared verb of one command, by the verb's name.
function declaredSocketVerbs(command: string): Record<string, CliSocketVerb> {
  return Object.fromEntries(
    Object.values(DECLARED_VERBS)
      .filter(({ cli }) => cli.command[0] === command)
      .map(({ cli }) => [cli.command[1], cli.verb]),
  );
}

function declaredWriteSocketVerbs(command: string): Record<string, CliSocketVerb> {
  return Object.fromEntries(
    Object.values<DeclaredWrite>(DECLARED_WRITES).flatMap(({ cli, socket }) =>
      "none" in cli || cli.command[0] !== command ? [] : [[cli.command[1], socket.verb]],
    ),
  );
}

// The chat commands whose socket verb has another name.
export const CHAT_SOCKET_VERBS: Record<string, CliSocketVerb> = {
  ...declaredSocketVerbs("chat"),
  "create-group": "groupCreate",
  delete: "chatDelete",
  ...declaredWriteSocketVerbs("chat"),
};

// What a verb returns. Chat, history, Access, automation, and account verbs print their socket verb's
// result; the JSON verbs of `dataset` and `app` return the result kinds
// listed above.
function verbReturns(command: string, name: string): string {
  const local = LOCAL_RESULTS[`${command} ${name}`];
  if (local) {
    const shape = shapeText(jsonSchema(local, "output")).replace(/^\{ /, "{ schemaVersion, ");
    return `With \`--json\`, prints \`${shape}\`.`;
  }
  const socketVerb =
    command === "file" && name === "duplicate"
      ? "fileDuplicate"
      : command === "links"
        ? declaredSocketVerbs("links")[name]
        : command === "inbox"
          ? { ...declaredSocketVerbs("inbox"), ...declaredWriteSocketVerbs("inbox") }[name]
          : command === "drawing"
            ? { ...declaredSocketVerbs("drawing"), ...declaredWriteSocketVerbs("drawing") }[name]
            : command === "workspace"
              ? name === "status"
                ? "workspaceStatus"
                : declaredSocketVerbs("workspace")[name]
              : command === "member-apps"
                ? {
                    ...declaredSocketVerbs("member-apps"),
                    ...declaredWriteSocketVerbs("member-apps"),
                  }[name]
                : command === "chat"
                  ? (CHAT_SOCKET_VERBS[name] ?? name)
                  : command === "history"
                    ? HISTORY_RESULTS[name]
                    : command === "document"
                      ? DOCUMENT_RESULTS[name]
                      : command === "automation"
                        ? AUTOMATION_RESULTS[name]
                        : command === "access"
                          ? ACCESS_RESULTS[name]
                          : command === "sync"
                            ? SYNC_RESULTS[name]
                            : command === "notices"
                              ? NOTICES_RESULTS[name]
                              : command === "share"
                                ? SHARE_RESULTS[name]
                                : command === "webhook"
                                  ? WEBHOOK_RESULTS[name]
                                  : command === "notes"
                                    ? NOTES_RESULTS[name]
                                    : command === "update"
                                      ? UPDATE_RESULTS[name]
                                      : command === "members"
                                        ? MEMBERS_RESULTS[name]
                                        : command === "version"
                                          ? VERSION_RESULTS[name]
                                          : command === "account"
                                            ? ACCOUNT_RESULTS[name]
                                            : command === "direct"
                                              ? DIRECT_RESULTS[name]
                                              : command === "collection"
                                                ? COLLECTION_RESULTS[name]
                                                : undefined;
  if (socketVerb !== undefined) {
    if (!Object.hasOwn(cliResultSchemas, socketVerb))
      throw new Error(`dohc ${command} ${name} has no result schema.`);
    const result = jsonSchema(cliResultSchemas[socketVerb as CliSocketVerb], "output");
    const shapes = (branches(result) ?? [result]).map((branch) =>
      shapeText(branch).replace(/^\{ /, "{ schemaVersion, "),
    );
    const socketNote = command === "access" ? ` Uses socket verb \`${socketVerb}\`.` : "";
    return `With \`--json\`, prints ${shapes.map((shape) => `\`${shape}\``).join(" or ")}.${socketNote}`;
  }
  if (command === "dataset") {
    return returnsLine(
      resultShapes(
        jsonSchema(DatasetResult, "output"),
        "kind",
        DATASET_RESULTS[name as DatasetAction],
      ),
    );
  }
  if (command === "app") {
    const responses = APP_RESPONSE_RESULTS[name];
    if (responses)
      return returnsLine(
        resultShapes(jsonSchema(OwnerAppResponsesResult, "output"), "action", [responses]),
      );
    return returnsLine(
      resultShapes(
        jsonSchema(OwnerAppPublicationResult, "output"),
        "kind",
        APP_RESULTS[name as AppAction],
      ),
    );
  }
  throw new Error(`The reference has no results for dohc ${command}.`);
}

function verbSection(command: string, name: string, verb: CliVerbSpec): string {
  const details = [
    ...(verb.take ?? []).map(
      (source) => `Set \`${source.field}\` to \`${source.path}\` from \`${source.from}\`.`,
    ),
    ...(verb.notes ?? []),
    ...(verb.freeText ? [`Put ${DASH_RULE}.`] : []),
  ];
  return [
    `#### \`dohc ${command} ${name}\``,
    verb.fields
      ? ""
      : shellBlock(["dohc", command, name, verb.operands, "[options]"].filter(Boolean).join(" ")),
    verb.summary,
    details.join(" "),
    verb.flags ? flagList(verb.flags) : "",
    verb.fields
      ? argumentList(jsonSchema(z.object(verb.fields), "input"), ["action"], verb.required)
      : "",
    verbReturns(command, name),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function commandSection(name: string, command: CliCommandSpec): string {
  const verbs = Object.entries(command.verbs);
  if (name === "dataset")
    checkCovered(name, Object.keys(command.verbs), Object.keys(DATASET_RESULTS));
  if (name === "app")
    checkCovered(name, Object.keys(command.verbs), [
      ...Object.keys(APP_RESULTS),
      ...Object.keys(APP_RESPONSE_RESULTS),
    ]);
  if (name === "history")
    checkCovered(name, Object.keys(command.verbs), Object.keys(HISTORY_RESULTS));
  if (name === "document")
    checkCovered(name, Object.keys(command.verbs), Object.keys(DOCUMENT_RESULTS));
  if (name === "collection")
    checkCovered(name, Object.keys(command.verbs), Object.keys(COLLECTION_RESULTS));
  if (name === "automation")
    checkCovered(name, Object.keys(command.verbs), Object.keys(AUTOMATION_RESULTS));
  if (name === "version")
    checkCovered(name, Object.keys(command.verbs), Object.keys(VERSION_RESULTS));
  if (name === "sync") checkCovered(name, Object.keys(command.verbs), Object.keys(SYNC_RESULTS));
  if (name === "share") checkCovered(name, Object.keys(command.verbs), Object.keys(SHARE_RESULTS));
  if (name === "members")
    checkCovered(name, Object.keys(command.verbs), Object.keys(MEMBERS_RESULTS));
  if (name === "access")
    checkCovered(name, Object.keys(command.verbs), Object.keys(ACCESS_RESULTS));
  if (name === "account")
    checkCovered(name, Object.keys(command.verbs), Object.keys(ACCOUNT_RESULTS));
  if (name === "direct")
    checkCovered(name, Object.keys(command.verbs), Object.keys(DIRECT_RESULTS));
  const jsonOperands = [
    ...new Set(verbs.filter(([, verb]) => verb.fields).map(([, verb]) => verb.operands)),
  ];
  return [
    `### \`dohc ${name}\``,
    jsonOperands.length > 0 ? shellBlock(`dohc ${name} <verb> ${jsonOperands.join(" | ")}`) : "",
    command.summary,
    command.notes.join(" "),
    name === "access" ? ACCESS_NOTES : "",
    name === "links"
      ? "`indexBuilding` is true while the link index is being built: seed work, pending updates, or eligible files without an index row. It carries across cursor pages; start a fresh walk to observe completion. `unchecked` names sources that could not be checked, including oversized files. These can keep `complete` false after building stops. `complete` describes the local index; `mountsCovered` separately reports mounted-share coverage. IPC, CLI, and MCP return these same fields."
      : "",
    name === "workspace"
      ? "`workspace search` works on the owning workspace only; standalone received shares and mounted shared folders are refused. `complete` is false when `indexBuilding` or `policyDegraded` is true, when `sharedChannelRowsUncovered` is non-zero, or when a short query exceeds its scan bound. `mountsCovered` is false when received folders are mounted under `shared-with-me/`. `truncated` is true when the response hit its 64 KiB wire cap. `workspace status` works in any workspace and omits owner sync fields inside a joined workspace or received share."
      : "",
    name === "sync"
      ? "The pause result records who paused and when. A person author has kind person, personId, and self. Show you when self is true. Person pause labels do not use profile names. An agent author has kind agent, agentId, onBehalfOf, and depth. Agent names are provenance and grant no authority."
      : "",
    name === "direct"
      ? "Account-scoped direct messages are off by default for CLI and MCP callers. Turn on **Allow CLI and MCP direct messages** in Settings › Agents to enable them. The desktop socket still refuses requests while any workspace agent run is active or when the caller passes a run secret, run id, or shared folder context. Because the local CLI socket trusts the OS user account, turning this setting on lets any program running under your computer account read and send direct messages through the running desktop app when no workspace agent run is active. For MCP, launch `dohc-mcp` with `--account-dms` (refused with `--share-access` or `DOHC_RUN_ID`) to expose `dohc_list_direct_conversations`, `dohc_read_direct_messages`, `dohc_send_direct_message`, `dohc_download_direct_attachment`, and `dohc_mark_direct_read`."
      : "",
    ...verbs.map(([verbName, verb]) => verbSection(name, verbName, verb)),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function cliSection(): string {
  return Object.entries(CLI_COMMANDS)
    .map(([name, command]) => commandSection(name, command))
    .join("\n\n");
}

function appChannelSection(): string {
  return APP_CHANNEL_REQUESTS.map(({ example, does, returns }) => {
    const { op, ...fields } = example;
    const keys = Object.keys(fields).map((key) => `\`${key}\``);
    return [
      `### \`${String(op)}\``,
      does,
      `Fields: ${keys.join(", ")}.`,
      `Answers ${returns.replace(/\.?$/, ".")}`,
    ].join("\n\n");
  }).join("\n\n");
}

export async function renderReference(): Promise<string> {
  const mcp = await mcpSection();
  return `# CLI, MCP, and app channel reference

<!-- Generated by packages/mcp/src/reference.ts. Change that file or the definitions it reads, then run:
pnpm --filter @dohc/mcp exec vitest run src/reference.test.ts -u -->

Agents and developers use this page to work with dohc from outside the app. It lists every tool of the desktop MCP server, every \`dohc\` command, and every app channel request, with its arguments and what it returns.

## Connect

- **MCP.** In dohc, open **Settings**, then **Agents**. Select **Add agent**, choose **Another agent**, and copy the **MCP config** into your agent's MCP settings. Each agent's page also has its config. The server works on one workspace. The config ends with \`--agent-id <id>\`, so your agent posts under that agent's name and waits for its own messages. While a run is on, History shows changes in this workspace as that agent's. Use **Start run** and **Stop run** under **History** on the agent's page.
- **CLI.** The \`dohc\` command talks to the running dohc app, so keep dohc open. Run it inside the workspace folder. Agents that dohc starts have it on their \`PATH\`.
- **Share links.** A share link has its own MCP server, \`dohc-share\`, with other tools. This page does not list them. Its address is \`/mcp/s/<secret>\` on the share's server, where \`<secret>\` is the text after \`#\` in the link. Add that address to an MCP client that supports MCP sign-in. The client opens a consent page, and a person selects **Allow**. Anyone who has the address can do this and get the link's full access, so share it only as you share the link. The [share-web README](../../services/share-web/README.md) describes each step.
- **Personal agents.** A remote agent signed in to your server account uses its own MCP server, \`dohc-personal\`, at \`/mcp/agent/w/<workspaceId>\` on that server (unrelated to a workspace named "Personal" or to Personal apps in a joined workspace). This page does not list its tools. Where the agent has Edit, \`dohc_read_document\` and \`dohc_edit_document\` read and edit a live document. They work only on a self-hosted server that runs its own session host. The owner must open the document in dohc on a desktop first. If a call answers with code \`preparing\`, call it again shortly. The [share-web README](../../services/share-web/README.md#live-documents) says what each other code means and what to tell the owner.

## Versions and changes

Agent prompts and scripts depend on these names. Before launch, a rename replaces the old name outright, with no alias.

- The desktop MCP server reports its version as \`${mcp.version}\`. A rename or removal of a tool, argument, or result field raises it.
- \`--json\` output carries \`schemaVersion: ${CLI_JSON_SCHEMA_VERSION}\`. A change to the shape of that output raises it.
- The CLI and the app must be the same build. Otherwise the CLI stops with \`CLI/app version mismatch — restart the app\`.

A tool or command that cannot do what was asked returns \`{ ok: false, reason }\`. MCP marks such a result as an error. The CLI exits with status 1 and prints the reason to stderr, or the whole reply with \`--json\`.

A desktop MCP tool refuses an argument it does not take. The error names that argument and lists the ones the tool takes.

Partial form creation returns \`{ kind: "partial", created, failedStage, reason, retry }\`. The CLI exits with status 1 and keeps the structured output. MCP marks the result as an error and keeps its structured content.

## Desktop MCP tools

${mcp.text}

## CLI

\`\`\`sh
dohc <command> <verb> [arguments] [options]
\`\`\`

\`dohc --help\`, \`dohc <command> --help\`, and \`dohc <command> <verb> --help\` print the same summaries, flags, and fields as this section. These options work with every verb:

${flagList(GLOBAL_FLAGS)}

Two environment variables also change what the CLI does:

- \`DOHC_RUN_ID\` links the messages that \`post\` and \`reply\` write to a local agent run.
- \`DOHC_STATE_DIR\` names the app's state folder when the CLI cannot find the running app in its default place.

On Windows, dohc starts a chat agent with \`NoDefaultCurrentDirectoryInExePath=1\`, so in cmd the agent must run a program in the workspace folder as \`.\\name\`, not by its bare name.

${cliSection()}

## App channel

An app page reads and changes its Collection through the app channel. The channel works in three places: an app open in a dohc tab, a published app opened from a share link, and a local app opened with \`dohc app launchLocal\`.

When the page loads, its parent window posts \`{ kind: "dohc-app-channel", version: 1, budget }\` with one \`MessagePort\`. The page keeps that port and posts each request to it as \`{ id, op, ...fields }\`. \`id\` is 1 to 64 letters, digits, \`_\`, or \`-\`, and no two requests in flight share one. The port answers \`{ id, ok: true, value }\`, or \`{ id, ok: false, status }\` with status 400, 404, 409, 413, 429, or 503.

The handshake's \`budget\` is \`{ maxInFlight, calls: { burst, refillMs }, files: { burst, refillMs } }\`. \`maxInFlight\` is how many requests can wait at once. Operation calls, uploads, and pending submissions spend \`calls\`, and file reads spend \`files\`, so a wall of photos never holds up a save. Each holds \`burst\` requests and gets one back every \`refillMs\` milliseconds. A request past either answers status 429.

The app calls only the operations its owner approved when publishing it. \`app.publish.json\` names them under \`dataset.operationIds\`. The page never sends a workspace, user, or revision, because the host supplies them.

${appChannelSection()}
`;
}
