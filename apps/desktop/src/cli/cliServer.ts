import {
  UPDATE_RESTART_ANSWER_MS,
  type UpdateActionResult,
  type UpdateCheckResult,
} from "@dohc/workspace-contracts/desktop-update";
import {
  MESSAGE_DELETE_FAILED,
  type GroupRuleLevel,
} from "@dohc/security-contract/workspace-members";
import type {
  AgentRunUndoKind,
  UndoAgentRunResult,
} from "@dohc/workspace-contracts/agent-run-undo";
import type { HeldNoteChangeInput, HeldNoteChangeResult } from "@dohc/workspace-engine-client";
import { ChatMessageWaiters } from "./chatMessageWaiters";
import { signalChatWrite, subscribeChatWrites } from "../workspaces/chatWriteSignals";
import { SECRET_READ_DENIED_REASON } from "@dohc/security-contract/engine-path-floor";
import { HistoryOperationId } from "@dohc/workspace-contracts/history-operation";
import type {
  InboxAddInput,
  InboxAddResult,
  InboxArchiveInput,
  InboxArchiveResult,
  InboxMoveInput,
  InboxMoveResult,
  InboxSource,
} from "@dohc/workspace-contracts/inbox";
import { creationPartialMessage } from "@dohc/cli/creation";
import { DATASET_ADMIN_ACTIONS, isReceivedListRequest } from "@dohc/cli/dataset";
import type { AgentNotice } from "../notices/agentNotices";
import {
  AUTOMATION_SERVER_INSTALL_ID,
  AUTOMATION_SERVER_OFF,
  type ScheduleHostResult,
} from "@dohc/workspace-contracts/relay";
import type {
  IncomingWebhookCreateInput,
  IncomingWebhookUpdateInput,
  IncomingWebhookCreatedResult,
  IncomingWebhooksState,
} from "@dohc/workspace-contracts/incoming-webhooks";
import type { WorkspaceSecretMetadataResult } from "@dohc/workspace-contracts/workspace-secrets";
import type { AgentNoticeOpens } from "../notices/agentNotices";
import { atomicReplaceFileSync } from "../atomicReplaceFile";
import {
  cliCapabilityId,
  cliUsageInvocation,
  isCliWriteRequest,
  type CliUsageInvocation,
} from "../usage/cliUsage";
import { nameSlug } from "@dohc/workspace-contracts/names";
import { makeFolderReference, missingAsNull } from "../workspaces/folderReference";
import {
  advanceCreatedList,
  keepCanvasLayout,
  listCanvases,
  nameRoomCanvas,
  removeWidget,
  roomCanvas,
  updateWidget,
  withRoomLayout,
  type RoomBuild,
} from "./canvas";
import { shareCanvas } from "./shareCanvas";
import type { RoomRunReads } from "../workspaces/roomReads";
import { agentDeletesOwn, type RoomWorkspace } from "../workspaces/room";
import { requestsLeftOut, type AgentRooms } from "../workspaces/sharedRoomRequests";
import { roomBrowser, type CliBrowser } from "./browser";
import { staysHere } from "../workspaces/largeFiles";
import { admitPath } from "../workspaces/workspaceFileMoves";
import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { WorkTargetInput } from "@dohc/workspace-engine-client/daemon";
import { SHARED_AUTOMATION_HISTORY_REASON } from "@dohc/workspace-contracts/automation-controls";
import type { WorkspacePolicyPath } from "@dohc/security-contract/effective-policy";
import {
  authorForCli,
  buildThreadContent,
  cliMessageId,
  cliThreadId,
  exactChannel,
  findThread,
  findThreadOrMessage,
  FILES_GROUP,
  groupForCli,
  listChannelThreads,
  listFileChats,
  listGroups,
  listGroupsWithThreads,
  listGroupThreads,
  loadChannels,
  loadMessagesByThread,
  loadThreads,
  readChat,
  readThreadDispatchState,
  resolveChannel,
  resolveMessageInThread,
  resolveThread,
  showChat,
  threadCounts,
  type ChatsHost,
  type LoadedThread,
  type ShownThreadRead,
} from "@dohc/workspace-operations/chats";
import {
  documentsUnavailable,
  readDocument,
  type DocumentsHost,
} from "@dohc/workspace-operations/documents";
import {
  answerDecision,
  postToGroup,
  replyInThread,
  sendToStream,
  type ChatDecision,
} from "@dohc/workspace-operations/chat-writes";
import {
  CLI_PROTOCOL_VERSION,
  CHAT_WATCH_TIMEOUT_MS,
  MAX_CLI_REQUEST_BYTES,
  NEXT_UPLOAD_PART,
  UPLOAD_PART_CHARS,
  cliUploadHeaderSchema,
  cliVersionMismatch,
  type CliUploadHeader,
  type CliFileWrite,
  cliRequestSchema,
  cliTransportResponseSchema,
  parseCliResult,
  type CliActor,
  type CliLinkTarget,
  type CliNoticeOpens,
  type CliCollectionQueryCursor,
  type CliGrepContextMessage,
  type CliGrepMatch,
  type CliReportedAgent,
  type CliRequest,
  type CliResultByVerb,
  DECLARED_VERBS,
  isDeclaredWriteVerb,
  isWindowReadVerb,
  type DeclaredWriteOf,
  type DeclaredWriteVerb,
  type SocketReadVerb,
  type WindowReadVerb,
  type VersionResolution,
} from "@dohc/cli/protocol";
import { versionNameRefusal } from "../ipc/errorWords";
import { versionFilesWords } from "./versionFilesWords";
import { nextStepWords } from "../ipc/bridgeContract";
import { renderThreadMarkdown } from "@dohc/cli/thread-markdown";
import { collectionVersionError } from "@dohc/workspace-contracts/collection";
import { PRESS_WAITING } from "@dohc/automation-executor/press-waiting";
import type {
  CollectionAutomationRun,
  CollectionAutomationRunDetail,
  CollectionAutomationApply,
  PressWaitReason,
} from "@dohc/automation-executor/collection-automations";
import type { NamedPress, NamedPressResult } from "../ipc/automationButtonsIpc";
import { isDohcMetadataPath, isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import {
  isSharedWithMePath,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
} from "@dohc/workspace-core";
import type {
  CollectionGetRecordParams,
  CollectionGetRecordResult,
  CollectionQueryCursor,
  CollectionQueryParams,
  CollectionQueryResult,
  CollectionRecord,
  CollectionSummary,
} from "@dohc/workspace-contracts/collection";
import type { ChangeAuthor } from "@dohc/workspace-contracts/engine";
import type {
  ChatAgentReader,
  ChatChannel,
  ChatChannelType,
  ChatMessage,
  ChatThread,
  LinkedChatStore,
  VersionedTextMoment,
  VersionedTextMomentSummary,
} from "@dohc/workspace-contracts/engine";
import {
  DaemonRefusalError,
  type AutomationPressActor,
  decodeCollectionValue,
  encodeCollectionValue,
  MAX_GRANULAR_CHAT_QUERY_CHARS,
  type ChatUnreadFileThread,
  type GranularChatMessageSearchResponse,
  type GranularChatMessageSearchResult,
  type KeptCopySaveResult,
  type RetainedCopiesDeleteResult,
  type RetainedCopiesListResult,
  VersionFilesError,
} from "@dohc/workspace-engine-client";
import type { AwaitableAgentDispatchStore } from "../agents/awaitableAgentDispatchStore";
import type { ChatDispatchService, QuietRunRefusal } from "../agents/chatDispatchService";
import {
  agentIdForChannelWireId,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { chmod, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { pathUnderRoot } from "../workspaces/workspaceRootIdentity";
import {
  AGENT_RUN_REFUSED,
  admitSocketCall,
  agentRunActive,
  callerPaths,
  CliCommandError,
  cliPathRejected,
  heldChangesUnavailable,
  isSecretPath,
  isEndedCopyRequest,
  isUpdateRequest,
  type EndedCopyRequest,
  keptCopiesUnavailable,
  keptEditsUnavailable,
  liveDocumentsUnavailable,
  namesDohc,
  pathFreeFailure,
  pathRuleOf,
  refuseOwnerOnlyIn,
  refusePathColon,
  resolveCliWorkspace,
  ROOM_BUILD_ACTIONS,
  tokenMatches,
  versionsUnavailable,
  withCallerPaths,
  type AdmittedCall,
  type UpdateRequest,
} from "./socketAdmission";
import type { ChatWrites } from "../workspaces/chatWrites";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import {
  changeAuthor,
  chatWriter,
  datasetAgent,
  editOrigin,
  liveAuthor,
  pressActor,
  type SocketWriter,
} from "./socketWriter";
import { normalizeChatMessageBody } from "@dohc/workspace-contracts/chat-message-body";
import type { AutomationRunRetry } from "../automations/automationNotices";
import type { LocalDatasetAgent } from "../workspaces/localDatasetHost";
import {
  LiveDocumentEditAppliedError,
  type LiveDocumentEditOrigin,
  type LiveDocumentEditOutcome,
} from "../workspaces/engineYDocSessionIpc";
import {
  PERSONAL_APP_ACTIONS,
  type OwnerAppPublicationRequest,
  type OwnerAppPublicationResult,
} from "@dohc/cli/app-publication";
import type { DocumentEdit } from "@dohc/ydoc-projection";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type {
  DrawingEdit,
  DrawingElementInput,
  DrawingWriteResult,
} from "@dohc/workspace-contracts/drawing";

export const CLI_SOCKET_FILE = "dohc-cli.sock";
const CLI_TOKEN_FILE = "dohc-cli-token";
export const CLI_ENDPOINT_FILE = "dohc-cli-endpoint";

const MAX_REQUEST_BYTES = MAX_CLI_REQUEST_BYTES;
const MAX_FTS_CANDIDATES = 50_000;
const ADMIN_READS: ReadonlySet<string> = new Set(["list", "describe", "invoke"]);
const ROOM_IS_WORKING = "A Room agent is working in this home. Try again after the run ends.";
const LIST_MOMENTS_HARD_LIMIT = 500;
const MAX_SOCKET_CONNECTIONS = 64;
const MAX_LARGE_UPLOADS = 4;
// A CLI request that has not answered by now loses its socket; work done for
// it, such as waiting for a created record, ends at the same bound.
export const CLI_REQUEST_DEADLINE_MS = 15_000;
const REGEX_SCAN_TIMEOUT_MS = 5_000;
const RUN_MESSAGE_LINK_ATTEMPTS = 3;
const RUN_MESSAGE_LINK_RETRY_MS = 25;
const RUN_MESSAGE_LINK_DEADLINE_MS = 1_000;
const RUN_MESSAGE_LINK_FOREGROUND_BUDGET_MS = 1_500;
const RUN_MESSAGE_LINK_RECOVERY_MAX_PENDING = 1_000;
const RUN_MESSAGE_LINK_RECOVERY_MAX_ATTEMPTS = 12;
const RUN_MESSAGE_LINK_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const RUN_MESSAGE_LINK_RECOVERY_FILE = "dohc-run-message-link-recovery.json";

const authEnvelopeSchema = z.object({ token: z.string() }).passthrough();
const versionEnvelopeSchema = z.object({ protocolVersion: z.number().int() }).passthrough();
const regexWorkerResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), matches: z.array(z.boolean()) }).strict(),
  z.object({ ok: z.literal(false) }).strict(),
]);

const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
try {
  const expression = new RegExp(workerData.pattern, workerData.ignoreCase ? "iu" : "u");
  parentPort.postMessage({
    ok: true,
    matches: workerData.texts.map((text) => expression.test(text)),
  });
} catch {
  parentPort.postMessage({ ok: false });
}
`;

type CliGranularChatMessageSearchResult = Pick<
  GranularChatMessageSearchResult,
  "threadId" | "messageId" | "text"
>;
type CliGranularChatMessageSearchResponse = Pick<GranularChatMessageSearchResponse, "saturated"> & {
  results: CliGranularChatMessageSearchResult[];
};
type CliUnreadFileThread = Pick<
  ChatUnreadFileThread,
  "threadId" | "messageCount" | "lastReadSequence"
>;

export interface AgentSecretHashes {
  hashes: readonly string[];
  thread?: boolean;
}

export interface CliRegistryWorkspace {
  workspaceId: string;
  rootPath: string;
  // A share view: the owner's surfaces refuse.
  readOnly?: boolean;
  canvasShareId?: string;
  // A share view of a whole workspace, at the member level. Its agents post
  // in Groups and create pages as the person does there.
  joined?: boolean;
}

// The desktop's one collection write seam. The shapes mirror
// `setCollectionRecordFields` / `createCollectionRecord` in
// `packages/automation-executor/src/collectionRecordEdits.ts` exactly, so main's
// wiring is a closure over that module's workspace-scoped edit context. The
// author is derived here, main-side, from the workspace identity plus the
// behavior-bearing actor kind; the request never supplies one. Field values
// are plain JSON: they land in the record's frontmatter Y.Doc map. Both
// functions throw on refusal (invalid path, engine off, "id" field, a held
// doc session, a taken record name, adoption not done by the request
// deadline).
export interface CliCollectionWriteSeam {
  setFields(input: {
    recordPath: string;
    fields: Record<string, unknown>;
    author: ChangeAuthor;
  }): Promise<{ path: string }>;
  createRecord(input: {
    collectionPath: string;
    name: string;
    recordId?: string;
    fields?: Record<string, unknown>;
    author: ChangeAuthor;
  }): Promise<
    | { path: string; recordId: string; kept?: Record<string, unknown> }
    | import("@dohc/cli/creation").CreationPartial
  >;
}

// Engine-backed collection access for the CLI verbs. Reads go to the engine
// adapter; the two writes go through the write seam.
export interface CliCollectionsPort {
  query(params: CollectionQueryParams): Promise<CollectionQueryResult>;
  getRecord(params: CollectionGetRecordParams): Promise<CollectionGetRecordResult>;
  writes: CliCollectionWriteSeam;
}

// Live Markdown documents for the document verbs. Main answers through the
// editor session that holds a document, so an edit reaches an open editor
// as the person's own typing would.
export interface CliDocumentsPort extends DocumentsHost {
  edit(input: {
    allowLossySourceSha256?: string;
    path: string;
    edit: DocumentEdit;
    origin: LiveDocumentEditOrigin;
  }): Promise<LiveDocumentEditOutcome>;
  // Creates the file the way the explorer does, then writes `markdown`
  // into its live session. Refuses a path that already exists.
  create(input: {
    path: string;
    markdown: string;
    origin: LiveDocumentEditOrigin;
  }): Promise<{ path: string }>;
}

type DrawingWrite = z.output<typeof DrawingWriteResult>;

export interface CliDrawingsPort {
  create(input: {
    path: string;
    elements: DrawingElementInput[];
    origin: LiveDocumentEditOrigin;
  }): Promise<DrawingWrite>;
  edit(input: {
    path: string;
    edit: DrawingEdit;
    origin: LiveDocumentEditOrigin;
  }): Promise<DrawingWrite>;
}

type CliVersionPage<Verb extends "versionList" | "versionCompare" | "versionConflicts"> = Omit<
  Extract<CliResultByVerb[Verb], { ok: true }>,
  "ok"
>;

// The versions menu's reads, for the owning workspace. Compare and conflict
// pages leave out secret-backed files and paths the workspace's rules don't
// track, as History does.
export interface CliVersionsPort {
  list(includeArchived?: boolean): Promise<CliVersionPage<"versionList">>;
  compare(
    versionId: string,
    afterPath?: string,
  ): Promise<Omit<CliVersionPage<"versionCompare">, "version"> | HistoryPolicyRefusal>;
  conflicts(
    afterConflictId?: string,
    pair?: { sourceVersionId: string; targetVersionId: string },
  ): Promise<CliVersionPage<"versionConflicts"> | HistoryPolicyRefusal>;
  // The versions menu's changes. Each first has the windows showing the
  // workspace save their open edits, and throws their reason when one can't.
  create(name: string): Promise<{ id: string; name: string }>;
  switch(versionId: string): Promise<{ changedFileCount: number }>;
  merge(
    versionId: string,
  ): Promise<{ mergedFileCount: number; unchangedFileCount: number; conflictCount: number }>;
  update(versionId: string): Promise<{
    mergedFileCount: number;
    unchangedFileCount: number;
    conflictCount: number;
    skippedProtectedFileCount: number;
  }>;
  archive(versionId: string, archived: boolean): Promise<void>;
  resolve(conflictId: string, resolution: VersionResolution): Promise<void>;
}

// Files dohc moved aside while it saved, because another program changed
// them meanwhile, and the step that moves one to a visible copy beside its
// file. The desktop's Notices row offers the same step.
export interface CliKeptCopiesPort {
  list(): Promise<{
    keptCopies: Array<{ id: number; path: string; keptAtMs: number }>;
    more: boolean;
    outsideWriteCopies?: [string, string, string][];
    protectedCopies?: [string, string, number][];
  }>;
  save(id: number): Promise<KeptCopySaveResult>;
  // A protected file's change a sync replaced, kept on this computer. The
  // same capture operations as the Notices row's Restore and Discard.
  restoreProtected(
    id: string,
    restoredBy: "you" | "agent",
  ): Promise<{ path: string; status: "restored" }>;
  discardProtected(id: string): Promise<{ path: string; status: "discarded" }>;
  // The Notices row's Keep a copy for a live note's outside change. False
  // when the file no longer holds one.
  keepOutsideChange(path: string): Promise<boolean>;
}

// Live documents whose edits the server refused, which dohc keeps on this
// computer or on the server, and the steps the desktop's Notices row offers
// for them: Save recovery copy, Try again, and a Stop run again for a Stop
// that kept them. Paths are workspace-relative.
export interface CliKeptEditsPort {
  list(): Promise<Extract<CliResultByVerb["liveKeptEdits"], { ok: true }>["keptEdits"]>;
  /** Shared notes whose edits wait on this computer for the server, so their files hold older text. */
  pendingShare(): Promise<readonly string[]>;
  /** New notes a share shows that the server has no file for until their editor is left. */
  pendingShareWhileOpen(): Promise<readonly string[]>;
  /** With an incident, saves exactly the kept edits it names. */
  saveRecoveryCopy(
    path: string,
    incident?: string,
  ): Promise<Omit<Extract<CliResultByVerb["saveRecoveryCopy"], { ok: true }>, "ok" | "folder">>;
  retry(path: string, incident: string): Promise<void>;
  stopAgain(
    path: string,
    incident: string,
  ): Promise<Pick<Extract<CliResultByVerb["stopAgain"], { ok: true }>, "keptEdits">>;
}

// The owner's Live documents list, and its Stop and Resume for one document,
// through the same desktop actions as the dialog. Paths are workspace-relative;
// the cursor is the list's own nextCursor. A Stop or Resume names its author.
export interface CliLiveDocumentsPort {
  list(
    cursor?: string,
  ): Promise<Omit<Extract<CliResultByVerb["liveDocuments"], { ok: true }>, "ok">>;
  stop(
    path: string,
    author: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
    objectId?: string,
  ): Promise<Pick<Extract<CliResultByVerb["liveStop"], { ok: true }>, "keptEdits" | "already">>;
  resume(
    path: string,
    author: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
  ): Promise<Pick<Extract<CliResultByVerb["liveResume"], { ok: true }>, "already" | "ended">>;
}

// Old file copies kept on a drive that cannot tell dohc whether a program
// still has one open, and the step that deletes listed ones. The desktop's
// Notices row offers the same step after the same warning.
export interface CliRetainedCopiesPort {
  list(): Promise<RetainedCopiesListResult>;
  delete(copies: readonly { id: number; revision: number }[]): Promise<RetainedCopiesDeleteResult>;
}

// The Automations panel's run history and Try again, for the automation
// verbs. Main answers with the same executor calls the panel's IPC makes,
// so a run is listed, read, and tried again under the same rules.
export interface CliAutomationsPort {
  list?(
    collectionPath: string,
  ): Promise<import("@dohc/workspace-contracts/automation-controls").AutomationDefinitionList>;
  switch?(
    collectionPath: string,
    input: import("@dohc/workspace-contracts/automation-controls").AutomationSwitchInput,
  ): Promise<import("@dohc/workspace-contracts/automation-controls").AutomationSwitchResult>;
  /** The engine id of an automation in the Collection at a path, or null when no Collection is there. */
  automationIdAt(collectionPath: string, id: string): Promise<string | null>;
  /** One page of runs, newest first, after `before`, and the `before` of the next page or null. */
  runs(
    automationId: string,
    before?: string,
  ): Promise<{ runs: CollectionAutomationRun[]; next: string | null }>;
  run(automationId: string, claimId: string): Promise<CollectionAutomationRunDetail | null>;
  /** The same reads of the workspace's self-hosted server's runs. Null when this computer cannot ask it as the owner. */
  serverRuns(
    automationId: string,
    before?: string,
  ): Promise<{ runs: CollectionAutomationRun[]; next: string | null } | null>;
  serverRun(automationId: string, claimId: string): Promise<CollectionAutomationRun | null>;
  /** Apply saved change on the workspace's self-hosted server, as its owner. */
  apply(change: {
    automationId: string;
    claimId: string;
    recordId: string;
    field: string;
  }): Promise<CollectionAutomationApply>;
  retry(input: {
    automationId: string;
    claimId: string;
    startOver: boolean;
  }): Promise<AutomationRunRetry>;
}

// Button presses for the press verb, through the same press path a window's
// press takes. `waiting` is why the run the press started waits, if it does.
export interface CliButtonsPort {
  inspect(
    input: Pick<NamedPress, "collectionPath" | "table">,
    by: AutomationPressActor,
  ): Promise<
    import("@dohc/automation-executor/collection-automations").CollectionAutomationButton[]
  >;
  press(
    input: Omit<NamedPress, "workspaceId">,
    by: AutomationPressActor,
  ): Promise<{ result: NamedPressResult; waiting: PressWaitReason | null }>;
}

// dohc can't read the workspace's History rules, so every History answer is
// this one, naming the files and nothing about any change.
export type HistoryPolicyRefusal = {
  status: "policy-unreadable";
  unreadable: WorkspacePolicyPath[];
};
export type HistoryReadRefusal = { status: "untracked" } | HistoryPolicyRefusal;

function historyPolicyUnreadable(refusal: HistoryPolicyRefusal, hidden = "History is hidden") {
  return {
    ok: false as const,
    status: "policy-unreadable" as const,
    unreadable: refusal.unreadable,
    reason: `${hidden} because dohc can't read ${refusal.unreadable.join(" and ")}`,
  };
}

// An agent you run, as this computer's settings and the workspace's registry
// entry describe it: its name and handle, the accounts its person posts as,
// and whether a post with no account is theirs.
export interface CliConnectedAgent {
  agentId: string;
  name: string;
  handle: string;
  requesters: string[];
  unattributedCounts: boolean;
}

// A workspace as the socket opens it, before admission names the writer.
export type CliOpenedWorkspace = Omit<CliWorkspaceContext, "writer">;

// A run dohc dispatched: its agent, and its engine id (null for a self-test).
export interface CliRunCaller {
  agentId: string;
  runId: string | null;
}

export interface CliWorkspaceContext extends CliRegistryWorkspace {
  signal?: AbortSignal;
  // Who the request writes as, decided when the socket admitted it.
  writer: SocketWriter;
  // The agent you run that the request named, checked against this
  // computer's settings. Absent for every other caller.
  connected?: CliConnectedAgent;
  // The accounts this computer's person posts as here, as an agent you run
  // reads them. Only their posts ask an unnamed agent; absent, none do.
  requesters?: Pick<CliConnectedAgent, "requesters" | "unattributedCounts">;
  // The run dohc dispatched that this request proved it is, with the run's
  // secret. The socket sets it per request; without it, the request is no run's.
  run?: CliRunCaller;
  // Like writer.agent.depth, a restriction even if a caller omits the run secret.
  inRoomRun?: boolean;
  // While a Room's run works here: which chat rows its reads may show.
  roomReads?: Pick<RoomRunReads, "visible" | "heading">;
  // For an agent caller: the Rooms it takes part in.
  agentRooms?: AgentRooms;
  // Proven automation-chained run (depth > 0), even when targeting another workspace.
  chainedRun?: boolean;
  // The live run authenticated by the caller's runSecret, even when the request
  // names a connected agent or targets another workspace.
  callerRun?: NonNullable<AgentRunSlot>["run"];
  // True when the request supplied a runSecret that no longer matches any live run.
  unmatchedRunSecret?: boolean;
  stopSync?(
    author?: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
  ): Promise<CliResultByVerb["stopSync"]>;
  shareCopy?(
    input: import("@dohc/workspace-contracts/share-copy").ShareCopyInput,
  ): Promise<import("@dohc/workspace-contracts/share-copy").ShareCopyResult>;
  shareLinkAgents?: {
    list(
      input: import("@dohc/workspace-contracts/share-link-agents").ShareLinkAgentsInput,
    ): Promise<
      import("@dohc/workspace-contracts/share-link-agents").ListRelayShareLinkAgentsResult
    >;
    disconnect(
      input: import("@dohc/workspace-contracts/share-link-agents").ShareLinkAgentDisconnectInput,
    ): Promise<
      import("@dohc/workspace-contracts/share-link-agents").DisconnectRelayShareLinkAgentResult
    >;
  };
  /** Share a canvas, change a share's level, or end it (canvasShareActions.ts). */
  canvasShares?: {
    create(
      body: import("../ipc/canvasShareActions").CanvasShareBody,
    ): Promise<Omit<CliResultByVerb["shareCanvas"], "canvas">>;
    setLevel(
      input: import("@dohc/workspace-contracts/canvas-share").ShareLevelInput,
    ): Promise<CliResultByVerb["shareLevel"]>;
    end(
      input: import("@dohc/workspace-contracts/canvas-share").ShareGrantInput,
    ): Promise<CliResultByVerb["shareEnd"]>;
  };
  // `beforeSend` runs just before the relay is asked, and refuses by throwing.
  members?(
    request: import("@dohc/cli/members").AgentMembersRequest,
    options?: { beforeSend?(): void },
  ): Promise<import("@dohc/cli/members").MembersResult>;
  memberApps?: {
    [Verb in "share" | "fork" | "promote" | "withdraw" | "sharing"]: (
      input: never,
    ) => Promise<Record<string, unknown>>;
  };
  access?: {
    refresh(): Promise<import("@dohc/workspace-contracts/access").AccessRefreshResult>;
    object(
      input: import("zod").infer<
        typeof import("@dohc/workspace-contracts/access").ObjectAccessInput
      >,
    ): Promise<import("@dohc/workspace-contracts/access").AccessAnswer>;
    sharing(
      input: import("zod").infer<
        typeof import("@dohc/workspace-contracts/access").SharingAccessInput
      >,
    ): Promise<import("@dohc/workspace-contracts/access").AccessAnswer>;
  };
  // `agent` is the agent this socket's write is, or null for the person.
  dataset?(
    request: import("@dohc/cli/dataset").CliDatasetRequest,
    agent: LocalDatasetAgent | null,
  ): Promise<import("@dohc/cli/dataset").DatasetResult>;
  // `origin` is the agent this socket's removal is, or null for the person.
  ownerAppResponses?(
    request: import("@dohc/cli/app-responses").OwnerAppResponsesRequest,
    origin: LiveDocumentEditOrigin | null,
  ): Promise<import("@dohc/cli/app-responses").OwnerAppResponsesResult>;
  appPublication?(
    request: OwnerAppPublicationRequest,
    agent?: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null,
    room?: RoomBuild | { room: true },
  ): Promise<OwnerAppPublicationResult>;
  store: LinkedChatStore;
  // Main's answer to whose account a person's read of this thread journals
  // under: the owner, checked against the signed-in account and joined
  // Groups. Absent or undefined, the read stays on this computer.
  accountReadOwner?(threadId: string): Promise<string | undefined>;
  dispatchStore: AwaitableAgentDispatchStore;
  readOnly: boolean;
  joined?: boolean;
  // A share that builds Personal apps (personalAppsAllowed): joined, or a named share still open.
  personalApps?: boolean;
  admin?(): boolean;
  // Makes, or finds, the work reference that names `target` in this workspace.
  makeWorkReference?(target: WorkTargetInput): Promise<string>;
  saveReceivedFile?(file: CliFileWrite): Promise<CliResultByVerb["fileWrite"]>;
  receivedFiles?(): Promise<{ paths: string[]; access: string }>;
  receivedCanvas?(): Promise<CliResultByVerb["canvasRead"]>;
  // False when a widget changed since the bounds a move names.
  moveReceivedWidgets?(
    moves: import("@dohc/workspace-contracts/canvas").MoveWidgets,
  ): Promise<boolean>;
  canvasLink?(
    reference: string,
  ): Promise<import("@dohc/workspace-contracts/links").WorkReferenceView | undefined>;
  // A save the engine holds for this path, as the held band's review shows it.
  heldChange?(
    path: string,
  ): Promise<import("@dohc/workspace-contracts/held-changes").HeldChange | null>;
  // New group, as the window's: the group and its folder.
  createGroup?(input: {
    name: string;
    purpose?: string;
    type?: ChatChannelType;
    level?: GroupRuleLevel;
  }): Promise<ChatChannel>;
  fileObjectIdForPath(path: string): Promise<string | null>;
  filePathForObjectId(objectId: string): Promise<string | null>;
  listMoments(input: {
    limit: number;
    objectId?: string;
    pathPrefix?: string;
  }): Promise<VersionedTextMomentSummary[] | HistoryPolicyRefusal>;
  // A refusal says why History hides a change, never its path or contents:
  // its rules no longer track a file it touched, or dohc can't read them.
  readMoment(momentId: string): Promise<VersionedTextMoment | HistoryReadRefusal | null>;
  daemonReads: {
    queryChatMessagesGranular(input: {
      query: string;
      limit: number;
    }): Promise<CliGranularChatMessageSearchResponse>;
    listUnreadFileThreads(input: {
      pageLimit: number;
      afterThreadId?: string;
    }): Promise<CliUnreadFileThread[]>;
  };
  // Absent when the workspace has no engine-backed collection access.
  collections?: CliCollectionsPort;
  documents?: CliDocumentsPort;
  drawings?: CliDrawingsPort;
  checkRoom?(room: { wireId: string; folder: string }): Promise<() => void>;
  writeFiles?(
    files: CliFileWrite[],
    origin: LiveDocumentEditOrigin,
    requestId: string,
    guard?: { check: (path: string) => void; expectedVersionId?: string },
  ): Promise<CliResultByVerb["fileWrite"]>;
  historyOperation?(input: {
    operationId: string;
    cursor?: string;
  }): Promise<CliResultByVerb["historyOperation"]>;
  historyUndo?(
    input: { operationId: string },
    origin: LiveDocumentEditOrigin,
  ): Promise<CliResultByVerb["historyUndo"]>;
  duplicateFile?(
    path: string,
    origin: LiveDocumentEditOrigin,
    requestId: string,
  ): Promise<CliResultByVerb["fileDuplicate"]>;
  movePath?(
    input: { fromPath: string; toPath: string; overwrite?: boolean; confirmNotVersioned?: boolean },
    origin: LiveDocumentEditOrigin,
    requestId: string,
  ): Promise<CliResultByVerb["fileMove"]>;
  deletePath?(
    path: string,
    origin: LiveDocumentEditOrigin,
    requestId: string,
    confirmNotVersioned?: boolean,
  ): Promise<CliResultByVerb["fileDelete"]>;
  // Absent in a shared view, which keeps no copies or versions of its own.
  versions?: CliVersionsPort;
  keptCopies?: CliKeptCopiesPort;
  agentRunUndo?: (
    agentRunId: string,
    planToken: string,
    origin: LiveDocumentEditOrigin,
    kind?: AgentRunUndoKind,
  ) => Promise<UndoAgentRunResult>;
  heldNoteChange?: (input: HeldNoteChangeInput) => Promise<HeldNoteChangeResult>;
  retainedCopies?: CliRetainedCopiesPort;
  keptEdits?: CliKeptEditsPort;
  liveDocuments?: CliLiveDocumentsPort;
  automations?: CliAutomationsPort;
  buttons?: CliButtonsPort;
  inbox?: {
    add(
      input: InboxAddInput,
      source: InboxSource,
      origin: LiveDocumentEditOrigin | null,
    ): Promise<InboxAddResult>;
    archive(
      input: InboxArchiveInput,
      origin: LiveDocumentEditOrigin | null,
    ): Promise<InboxArchiveResult>;
    move(input: InboxMoveInput, origin: LiveDocumentEditOrigin | null): Promise<InboxMoveResult>;
  };
}

export interface CliRunMessageLink {
  workspaceId: string;
  runId: string;
  messageId: string;
}

// The app's reader of each declared read the window offers.
export type DeclaredReaders<Workspace> = {
  [Verb in WindowReadVerb]: (
    workspace: Workspace,
    input: z.output<(typeof DECLARED_VERBS)[Verb]["input"]>,
  ) => Promise<z.output<(typeof DECLARED_VERBS)[Verb]["result"]>>;
};

export interface CliToolInvocationEvent {
  door: "cli" | "mcp";
  capabilityId: string;
  outcome: "ok" | "error" | "refused";
  durationMs: number;
}

export interface CliServerOptions {
  privateAsk?(secret: string): import("../agents/privateAsk").AskCaller | undefined;
  recordSuccess?(invocation: CliUsageInvocation): unknown;
  onToolInvoked?(event: CliToolInvocationEvent): unknown;
  // The server account this computer is connected to. Its verbs need no
  // workspace.
  serverAccount?: Pick<
    import("../workspaces/serverAccountDeletion").ServerAccountDeletion,
    "preview" | "delete"
  >;
  // Copies of ended shares. Its verbs act on this computer's list and folders.
  endedCopies?: Pick<import("../workspaces/endedCopy").EndedCopies, "preview" | "trash" | "keep">;
  stateDir: string;
  listWorkspaces(): readonly CliRegistryWorkspace[];
  openWorkspace(
    workspace: CliRegistryWorkspace,
    ask?: import("../agents/privateAsk").AskCaller,
  ): Promise<CliOpenedWorkspace>;
  readWorkspaceStatus?(
    workspace: CliRegistryWorkspace,
    scope: { mountedShare: boolean },
  ): Promise<CliResultByVerb["workspaceStatus"]>;
  // The signed-in person's Notices rows that open in this workspace.
  notices?(workspaceId: string): Promise<AgentNotice[]>;
  // Tells the person their agent commented on a file or replied in a comment.
  agentCommented?(comment: {
    workspaceId: string;
    threadId: string;
    messageId: string;
    started: boolean;
    path: string | null;
    authorName: string;
    body: string;
  }): Promise<void>;
  // Settings' automation host and incoming webhooks, for the owner's own agents.
  agentSetup?: {
    readHost(workspaceId: string): Promise<ScheduleHostResult>;
    useServer(workspaceId: string, generation: number): Promise<ScheduleHostResult>;
    listSecrets(workspaceId: string): Promise<WorkspaceSecretMetadataResult>;
    listWebhooks(workspaceId: string): Promise<IncomingWebhooksState>;
    createWebhook(
      workspaceId: string,
      input: IncomingWebhookCreateInput,
    ): Promise<IncomingWebhookCreatedResult>;
    updateWebhook(
      workspaceId: string,
      input: IncomingWebhookUpdateInput,
    ): Promise<IncomingWebhooksState>;
    rotateWebhook(workspaceId: string, webhookId: string): Promise<IncomingWebhookCreatedResult>;
    /** False when no such webhook was there to delete. */
    deleteWebhook(workspaceId: string, webhookId: string): Promise<boolean>;
  };
  updates?: {
    check(): Promise<UpdateCheckResult>;
    download(): Promise<UpdateActionResult>;
    install(): Promise<UpdateActionResult>;
  };
  // The app's reader for each declared verb. A verb without one is unavailable.
  reads?: Partial<DeclaredReaders<CliRegistryWorkspace>>;
  // Messages, reactions, and decisions go through the same module renderer
  // chat uses, so a CLI or MCP write gets the same checks and effects.
  chatWrites: ChatWrites;
  // Try again for a conversation's stopped agent request, as the chat runs it.
  chatRuns?: Pick<
    ChatDispatchService,
    | "dispatchStateForThread"
    | "retryStoppedRun"
    | "endRunQuietly"
    | "selfTestReply"
    | "takeCanvasTitle"
  >;
  localUserDisplayName(): string;
  // The person this computer's agents work for: the account, or this
  // installation's id when signed out.
  localPersonId(): string;
  // The run holding the workspace's run slot, or null. A request's writer
  // reads it once, when the socket admits the request.
  agentRunSlot(workspaceId: string): AgentRunSlot;
  // A home as its Rooms are checked, for what an agent may do there.
  // Without it, every Room reads as shared.
  roomHome?(workspaceId: string): RoomWorkspace | null;
  // Asks for a home's Rooms to be checked again when dohc can't tell whether
  // one is shared, as after a pull. See `checkRoom` in shareRoster.ts for
  // how checks are paced.
  relistRoom?(workspaceId: string): void;
  // An agent waits on a home's Rooms until it calls the function this returns.
  waitRoom?(workspaceId: string): () => void;
  // Which messages a Room's run may read in its Room. Without it, none.
  ownRoomMessage?(
    workspaceId: string,
  ): (message: Pick<ChatMessage, "author" | "authorUserId">) => boolean;
  // Whether an agent run is active in any workspace on this computer.
  anyAgentRun(): boolean;
  // Whether a Room run or an automation-chained run is active in any workspace.
  anyRoomOrAutomationRun(): boolean;
  // Whether your agent is answering a private question on this computer.
  anyPrivateQuestion(): boolean;
  // Whether a Room's run is active in any workspace on this computer.
  anyRoomRun(): boolean;
  // The driver of canvas web pages, once the windows can show them.
  browser?(): CliBrowser | undefined;
  // Whether a canvas widget's app is open; undefined before the windows can say.
  appOpen?(workspaceId: string, widgetId: string): boolean | undefined;
  agentRunWorkspace(runId: string): string | undefined;
  // The live run holding this run secret across attached workspaces, or null.
  agentRunBySecret(runSecret: string): AgentRunSlot;
  // The agent you run with this id in this computer's settings, as it reads
  // and writes in the workspace, or null when no agent you run has the id.
  connectedAgent(workspaceId: string, agentId: string): Promise<CliConnectedAgent | null>;
  // The SHA-256s of the secrets Settings › Agents gave this agent you run, or
  // none, such as for one set up before agents had secrets. `thread` is set
  // for an agent with a thread, whose secret lasts until dohc quits.
  agentSecretHashes(agentId: string): Promise<AgentSecretHashes>;
  // An agent you run started a chat wait. The returned function runs once
  // when the wait ends, aborts or times out.
  agentWaiting?(agentId: string): (hold?: boolean) => void;
  // Runs once a command has made its last durable change; "chat" if only chat changed.
  onWrite?(
    workspace: CliWorkspaceContext,
    change: "chat" | "any" | { path: string },
  ): void | Promise<void>;
  // A chat read has no renderer poll behind it — with no window open, nothing
  // else ever runs a sync pass for it. Awaited (up to a bound — see
  // CHAT_READ_SYNC_BUDGET_MS) before the verb reads the store, the same
  // bounded rotating pass the renderer's reads trigger. `target` names the
  // read's own channel or thread, when the verb's args carry one, so that
  // channel is covered even past the pass's own row bound.
  onRead?(
    workspace: CliWorkspaceContext,
    target?: { channelId: string } | { threadId: string },
  ): void | Promise<void>;
  onError?(error: unknown): void;
  onDebug?(message: string): void;
  nowMs?: () => number;
  platform?: NodeJS.Platform;
  regexScanTimeoutMs?: number;
  chatReadSyncBudgetMs?: number;
  runMessageLinkRetryMs?: number;
  runMessageLinkDeadlineMs?: number;
  /** How many finished results and forgotten request ids each workspace keeps; tests lower them. */
  requestIdLimits?: { results: number; ids: number };
  runMessageLinkForegroundBudgetMs?: number;
  runMessageLinkRecoveryRetryMs?: number;
  runMessageLinkRecoveryMaxPending?: number;
  runMessageLinkRecoveryMaxAttempts?: number;
  runMessageLinkRecoveryMaxAgeMs?: number;
  onRunMessageLinkPending?(link: CliRunMessageLink): void;
  onRunMessageLinkSettled?(link: CliRunMessageLink): void;
  onRunMessageLinkAbandoned?(link: CliRunMessageLink): void;
}

export interface CliServerHandle {
  socketPath: string;
  tokenPath: string;
  close(): Promise<void>;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

function cliErrorLine(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unexpected CLI failure.";
  const message = oneLine(raw) || "Unexpected CLI failure.";
  return namesDohc(message) ? message : `dohc: ${message}`;
}

// A conversation a notice opens, under the ids `show` takes.
function cliNoticeOpens(opens: AgentNoticeOpens): CliNoticeOpens {
  if (opens.to !== "chat") return opens;
  const { message, ...chat } = opens;
  return {
    ...chat,
    thread: cliThreadId(opens.thread),
    ...(message === undefined ? {} : { message: cliMessageId(message) }),
  };
}

// A history row carries only facts the path admission checked. The moment's
// free-form summary is not sent: a rename's reads "Renamed <before> to <after>",
// and its before path may be one current policy no longer admits.
function rawMomentSummary(
  moment: Pick<
    VersionedTextMomentSummary,
    "id" | "recordedAtMs" | "operation" | "path" | "versionId" | "metadata" | "authors"
  >,
  includeFiles: boolean,
) {
  return {
    id: moment.id,
    ...(HistoryOperationId.safeParse(moment.metadata.correlationId).success
      ? { operationId: moment.metadata.correlationId }
      : {}),
    recordedAtMs: moment.recordedAtMs,
    source: "workspace-engine" as const,
    operation: moment.operation,
    path: moment.path,
    versionId: moment.versionId,
    ...(moment.authors ? { authors: moment.authors } : {}),
    fileCount: 1 as const,
    ...(includeFiles ? { files: [{ path: moment.path, operation: moment.operation }] } : {}),
  };
}

function mcpFailure(error: unknown, fallback: string) {
  const reason = error instanceof Error ? error.message : fallback;
  return { ok: false as const, reason };
}

function ownerSetupRefusal(context: CliWorkspaceContext, options: CliServerOptions): string | null {
  if (context.readOnly)
    return "Only the owner's own agents can do this. Run it from your own workspace's folder.";
  if (!options.agentSetup) return "Workspace setup is unavailable here.";
  if (agentRunActive("ownerSetup", context, options)) return AGENT_RUN_REFUSED.ownerSetup;
  return null;
}

// The owner's setup, or the refusal ownerSetupRefusal gives.
function ownerSetup(context: CliWorkspaceContext, options: CliServerOptions) {
  const refused = ownerSetupRefusal(context, options);
  if (refused) throw new CliCommandError(refused);
  return options.agentSetup!;
}

function collectionsUnavailable() {
  return {
    ok: false as const,
    reason: "collections are not available in this workspace",
  };
}

// Collection values enter and leave the CLI socket in the engine wire's JSON
// encoding; the engine adapter speaks decoded CollectionValue on both sides.
// A Collection as the CLI names it: by its path. Its object id stays in dohc.
function cliCollection({ objectId: _objectId, ...collection }: CollectionSummary) {
  return collection;
}

function encodedCollectionRecord(record: CollectionRecord) {
  return {
    id: record.id,
    path: record.path,
    conflicted: record.conflicted,
    values: record.values.map((value) => ({
      field: value.field,
      value: encodeCollectionValue(value.value),
      validation: value.validation,
      resolvedRelations: value.resolvedRelations,
    })),
  };
}

function encodedCollectionCursor(cursor: CollectionQueryCursor) {
  return {
    sortValues: cursor.sortValues.map((entry) => ({
      present: entry.present,
      value: encodeCollectionValue(entry.value),
    })),
    recordPath: cursor.recordPath,
    recordId: cursor.recordId,
  };
}

function decodedCollectionCursor(cursor: CliCollectionQueryCursor): CollectionQueryCursor {
  return {
    sortValues: cursor.sortValues.map((entry) => ({
      present: entry.present,
      value: decodeCollectionValue(entry.value),
    })),
    recordPath: cursor.recordPath,
    recordId: cursor.recordId,
  };
}

// A work report says where an agent's work stands, so a person's message
// carries none. The engine refuses one too; this names the fix.
function refusePersonWork(actor: CliActor, work: unknown): void {
  if (work !== undefined && actor !== "agent") {
    throw new CliCommandError("Only an agent reports work. Add --as-agent, or drop --work.");
  }
}

// A person edits documents and records in the app. Through this socket, an
// edit or a creation is an agent's, refused in the same words for both.
const EDIT_AS_AGENT_REFUSAL =
  'a document edit through the CLI socket is recorded as an agent\'s; send actor "agent"';
const CREATE_AS_AGENT_REFUSAL =
  'a document created through the CLI socket is recorded as an agent\'s; send actor "agent"';

function retainedCopiesUnavailable() {
  return {
    ok: false as const,
    reason: "Old file copies are kept only in the owning workspace. Open it to continue.",
  };
}

const SHARED_VIEW_AUTOMATIONS = SHARED_AUTOMATION_HISTORY_REASON;
const SERVER_RUNS_UNREADABLE =
  "Your server has no runs in this workspace that this computer can read.";

// Try again as the panel answers it, in words for an agent: a run that
// would start over needs startOver, as the panel's confirmation asks.
function automationRetryResult(result: AutomationRunRetry): CliResultByVerb["automationRetry"] {
  switch (result.status) {
    case "queued":
      return { ok: true, status: "queued" };
    case "switched-off":
      return {
        ok: false,
        status: result.status,
        target: result.target,
        reason: "This automation is switched off. Open its controls to turn it on, then try again.",
      };
    case "definition-changed":
      return {
        ok: false,
        status: result.status,
        repeatsMessages: result.repeatsMessages,
        ...(result.repeatsWebhooks ? { repeatsWebhooks: true } : {}),
        reason: [
          "This automation changed since the run failed.",
          "Running it again starts from the first step and can repeat changes it already made.",
          ...(result.repeatsMessages
            ? ["Posts and notices it already sent may be sent again."]
            : []),
          ...(result.repeatsWebhooks
            ? ["Webhook requests it already sent may be sent again."]
            : []),
          "To do that, try again with --start-over, or startOver: true.",
        ].join(" "),
      };
    case "refused":
      return {
        ok: false,
        reason: result.reason,
        ...(result.notice ? { notice: result.notice } : {}),
      };
  }
}

function cliChange(write: CollectionAutomationRun["writes"][number]) {
  if (write.kind !== "field") return write;
  const { sharedFileUpdate: _draft, sharedFileUpdateState: state, applied, ...change } = write;
  return { ...change, ...(state ? { state } : {}), ...(applied ? { applied } : {}) };
}

function automationRunFields(run: Omit<CollectionAutomationRun, "writes">) {
  return {
    run: run.claimId,
    state: run.state,
    error: run.error,
    createdAtMs: run.createdAtMs,
    updatedAtMs: run.updatedAtMs,
    trigger: run.trigger,
    definitionChanged: run.definitionChanged,
    neverStarted: run.neverStarted,
    chainStopped: run.chainStopped,
    undone: run.undone,
    ...(run.unsentChangesLost ? { unsentChangesLost: true as const } : {}),
  };
}

function automationPressResult(pressed: {
  result: NamedPressResult;
  waiting: PressWaitReason | null;
}): CliResultByVerb["automationPress"] {
  const { result, waiting } = pressed;
  if ("confirm" in result) {
    const names = result.confirm
      .map((action) => `"${action.label}" (--confirm ${action.name})`)
      .join(", ");
    return {
      ok: false,
      reason: `This press runs actions dohc cannot undo: ${names}. Confirm each by name to run them.`,
      confirm: result.confirm,
    };
  }
  if (result.busy) return { ok: false, reason: result.reason };
  if ("relayed" in result) return { ok: true, relayed: true };
  return {
    ok: true,
    run: result.claimId,
    outcome: result.settled?.outcome ?? null,
    error: result.settled?.error ?? null,
    waiting: waiting === null ? null : PRESS_WAITING[waiting],
  };
}

const QUIET_RUN_REFUSALS: Record<QuietRunRefusal, string> = {
  "not-running":
    "Only a running agent run that an automation started can end with nothing to report.",
  "other-thread": "Send nothingToReport in the thread this run was started for.",
  person: "A person asked for this run. Reply to them.",
};

async function readReplyThread(
  context: CliWorkspaceContext,
  chats: ChatsHost,
  input: string,
): Promise<{ threadId: string; messages: ChatMessage[] }> {
  try {
    const messages = await context.store.listMessages({
      workspaceId: context.workspaceId,
      threadId: input,
    });
    return { threadId: input, messages };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "thread-not-found") throw error;
  }
  const threadId = (await findThread(chats, await loadChannels(chats), input)).thread.id;
  const messages = await context.store.listMessages({ workspaceId: context.workspaceId, threadId });
  return { threadId, messages };
}

// Where a run's reply goes when the agent names no message: under the
// message the asking one replied to, so a question asked in a thread of a
// conversation is answered in that thread. A post's comments stay top-level.
async function askingThreadParent(
  context: CliWorkspaceContext,
  threadId: string,
  messages: readonly ChatMessage[],
  runId: string | null | undefined,
  onError: CliServerOptions["onError"],
): Promise<ChatMessage | undefined> {
  if (!runId) return undefined;
  try {
    const run = await context.dispatchStore.getRunRecord(runId);
    if (!run || run.workspaceId !== context.workspaceId || run.threadId !== threadId)
      return undefined;
    const parentId = messages.find(
      (message) => message.id === run.triggerMessageId,
    )?.parentMessageId;
    const parent = parentId ? messages.find((message) => message.id === parentId) : undefined;
    if (!parent) return undefined;
    const { thread } = await context.store.getThread({
      workspaceId: context.workspaceId,
      threadId,
    });
    return thread.lane === "chat" ? parent : undefined;
  } catch (error) {
    // The reply still posts, in the conversation itself.
    onError?.(
      new Error(
        `Could not find the thread for an agent reply, so it posts to the conversation. runId=${runId}`,
        { cause: error },
      ),
    );
    return undefined;
  }
}

// Which agent reads: an agent you run as itself, then the agent of `runId`,
// a run dohc dispatched, then the unnamed agents.
function chatAgentReader(context: CliWorkspaceContext, runId: string | null): ChatAgentReader {
  const { connected } = context;
  if (connected) {
    return {
      kind: "connected",
      agentId: connected.agentId,
      handle: connected.handle,
      requesters: connected.requesters,
      unattributedCounts: connected.unattributedCounts,
    };
  }
  if (runId !== null) return { kind: "run", runId };
  const { requesters = [], unattributedCounts = false } = context.requesters ?? {};
  return { kind: "unnamed", requesters, unattributedCounts };
}

async function markShownThreadRead(
  context: CliWorkspaceContext,
  actor: CliActor,
  reader: ChatAgentReader,
  { threadId, messageCount, latest }: ShownThreadRead,
): Promise<void> {
  if (latest === null) return;
  if (actor === "agent") {
    await context.store.markThreadReadByAgent({
      workspaceId: context.workspaceId,
      reader,
      threadId,
      upTo: latest,
    });
    return;
  }
  const replicationOwnerUserId = await context.accountReadOwner?.(threadId);
  await context.store.markThreadRead({
    workspaceId: context.workspaceId,
    threadId,
    upToSequence: messageCount,
    ...(replicationOwnerUserId ? { replicationOwnerUserId } : {}),
  });
}

async function workspaceRelativePath(
  context: CliWorkspaceContext,
  cwd: string,
  path: string,
  noun: string,
): Promise<string> {
  const absolute = resolve(cwd, path);
  const root = await realpath(resolve(context.rootPath));
  let canonical: string;
  try {
    const placed = await pathUnderRoot(root, await realpath(absolute));
    if (placed === null) {
      throw new CliCommandError(`${noun} is outside this workspace: ${path}`);
    }
    canonical = placed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    const realParent = await pathUnderRoot(
      root,
      await realpath(dirname(absolute)).catch(() => {
        throw new CliCommandError(`${noun} is not a tracked workspace file: ${path}`);
      }),
    );
    if (realParent === null) {
      throw new CliCommandError(`${noun} is outside this workspace: ${path}`);
    }
    const suppliedName = basename(path);
    const unresolved = join(realParent, basename(absolute));
    if (basename(unresolved) !== suppliedName) {
      throw new CliCommandError(`${noun} is outside this workspace: ${path}`);
    }
    canonical = unresolved;
  }
  return relative(root, canonical).split(sep).join("/");
}

async function resolveAttachments(
  context: CliWorkspaceContext,
  cwd: string,
  paths: readonly string[],
): Promise<Array<{ objectId: string; pathHint: string }>> {
  return Promise.all(
    paths.map(async (path) => {
      const pathHint = await workspaceRelativePath(context, cwd, path, "attachment");
      const objectId = await context.fileObjectIdForPath(pathHint);
      if (!objectId) {
        throw new CliCommandError(`attachment is not a tracked workspace file: ${path}`);
      }
      return { objectId, pathHint };
    }),
  );
}

function normalizeMatchedText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function grepContextMessage(message: ChatMessage): CliGrepContextMessage {
  return {
    messageId: cliMessageId(message.id),
    author: authorForCli(message),
    createdAtMs: message.createdAtMs,
    text: normalizeMatchedText(message.body),
  };
}

function sinceThreshold(value: string | undefined, nowMs: number): number | null {
  if (!value) return null;
  const duration = /^(\d+)d$/u.exec(value);
  if (duration) {
    const days = Number(duration[1]);
    if (Number.isSafeInteger(days) && days >= 0) {
      return nowMs - days * 24 * 60 * 60 * 1000;
    }
  }
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  throw new CliCommandError(`invalid --since value: ${value}`);
}

function messageMatchesFrom(message: ChatMessage, from: string | undefined): boolean {
  if (!from) return true;
  const normalized = from.toLocaleLowerCase();
  return (
    message.author.kind === normalized ||
    message.author.displayName.toLocaleLowerCase().includes(normalized)
  );
}

function substringTextMatcher(input: {
  pattern: string;
  ignoreCase: boolean;
}): (text: string) => boolean {
  const caseSensitive = !input.ignoreCase && /\p{Lu}/u.test(input.pattern);
  const needle = caseSensitive ? input.pattern : input.pattern.toLocaleLowerCase();
  return (text) => {
    const haystack = caseSensitive ? text : text.toLocaleLowerCase();
    return haystack.includes(needle);
  };
}

async function regexMatchesForTexts(
  input: { pattern: string; ignoreCase: boolean; texts: string[] },
  timeoutMs: number,
): Promise<boolean[]> {
  return new Promise<boolean[]>((resolveMatches, rejectMatches) => {
    const worker = new Worker(REGEX_WORKER_SOURCE, {
      eval: true,
      workerData: input,
    });
    let settled = false;
    const finish = (task: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      void worker.terminate();
      task();
    };
    const deadline = setTimeout(() => {
      finish(() => rejectMatches(new CliCommandError("regular expression scan timed out")));
    }, timeoutMs);
    worker.once("message", (raw: unknown) => {
      const response = regexWorkerResponseSchema.safeParse(raw);
      if (
        !response.success ||
        (response.data.ok && response.data.matches.length !== input.texts.length)
      ) {
        finish(() => rejectMatches(new CliCommandError("regular expression scan failed")));
        return;
      }
      if (!response.data.ok) {
        finish(() =>
          rejectMatches(new CliCommandError(`invalid regular expression: ${input.pattern}`)),
        );
        return;
      }
      const matches = response.data.matches;
      finish(() => resolveMatches(matches));
    });
    worker.once("error", () => {
      finish(() => rejectMatches(new CliCommandError("regular expression scan failed")));
    });
    worker.once("exit", (code) => {
      if (settled) return;
      const detail = code === 0 ? "ended without a response" : `exited with code ${code}`;
      finish(() => rejectMatches(new CliCommandError(`regular expression scan failed: ${detail}`)));
    });
  });
}

async function queryFtsCandidates(
  context: CliWorkspaceContext,
  query: string,
  onDebug?: (message: string) => void,
): Promise<{ threadIds: Set<string>; messageIds: Set<string> } | null> {
  if ([...query.trim()].length < 3) return null;
  if ([...query.trim()].length > MAX_GRANULAR_CHAT_QUERY_CHARS) return null;
  let response: CliGranularChatMessageSearchResponse;
  try {
    response = await context.daemonReads.queryChatMessagesGranular({
      query,
      limit: MAX_FTS_CANDIDATES,
    });
    // A saturated prefilter is not exhaustive. Fall back to the full body scan
    // below so the optimization can never change grep's results at scale.
    if (response.saturated) return null;
    const threadIds = new Set<string>();
    const messageIds = new Set<string>();
    for (const row of response.results) {
      threadIds.add(row.threadId);
      if (row.messageId) messageIds.add(row.messageId);
    }
    return { threadIds, messageIds };
  } catch (error) {
    const detail = oneLine(error instanceof Error ? error.message : "unknown daemon read failure");
    onDebug?.(`grep daemon prefilter failed; falling back to full scan: ${detail}`);
    return null;
  }
}

async function humanUnreadFileThreadIds(context: CliWorkspaceContext): Promise<Set<string>> {
  const threadIds = new Set<string>();
  let afterThreadId: string | undefined;
  for (;;) {
    const rows = await context.daemonReads.listUnreadFileThreads({
      pageLimit: 500,
      ...(afterThreadId ? { afterThreadId } : {}),
    });
    for (const row of rows) threadIds.add(row.threadId);
    if (rows.length < 500) return threadIds;
    const next = rows.at(-1)?.threadId;
    if (!next || next === afterThreadId) {
      throw new Error("Daemon unread-file pagination did not advance.");
    }
    afterThreadId = next;
  }
}

function safePathSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return safe || "chat";
}

async function notifyWrite(
  options: CliServerOptions,
  context: CliWorkspaceContext,
  change: "chat" | "any" = "any",
): Promise<void> {
  signalChatWrite(context.workspaceId);
  try {
    await options.onWrite?.(context, change);
  } catch (error) {
    options.onError?.(error);
  }
}

// The chat operations read through the workspace's own store and lookups.
// Provisioning General writes outside chatWrites, so it is reported here.
function chatsHost(context: CliWorkspaceContext, options: CliServerOptions): ChatsHost {
  return {
    workspaceId: context.workspaceId,
    store: context.store,
    fileObjectId: (path) => context.fileObjectIdForPath(path),
    filePath: (objectId) => context.filePathForObjectId(objectId),
    dispatch: (threadId) =>
      readThreadDispatchState(context.dispatchStore, context.workspaceId, threadId),
    writable: !context.readOnly,
    provisioned: () => notifyWrite(options, context),
    errorDetail: "full",
    // The workspace's own store hides no thread from its lists. Its list
    // gives a file's thread as the file's own list does, titled by its comment
    // and not the passage it quotes, so a read by id gives it that way too.
    exact: {
      getMessage: (input) => context.store.getMessage(input),
      getThread: async (input) => {
        const found = await context.store.getThread(input);
        const objectId = found.thread.linkedFile?.objectId;
        if (objectId === undefined) return found;
        const listed = (
          await context.store.listThreadsForFile({ workspaceId: input.workspaceId, objectId })
        ).find((thread) => thread.id === found.thread.id);
        return listed ? { ...found, thread: listed } : found;
      },
    },
  };
}

// The CLI client gives up after its 30 s responseWaitMs; cliServer.test.ts
// keeps this budget below it. An unbounded await of the sync pass (up to
// SHARED_CHANNEL_SYNC_PASS_ROWS rows, each up to its own relay timeout) can
// outlast that timeout and kill the read entirely, which is worse than the
// stale read a bound leaves behind. A hook failure must never block a read for
// local data that already exists either — the same offline-degrades-silently
// contract the sync pass itself keeps.
export const CHAT_READ_SYNC_BUDGET_MS = 10_000;

// A pass past the budget keeps running detached (see notifyRead below). A
// slow relay behind a stream of reads would otherwise start one detached pass
// per read — main.ts's own serializer only stops them running concurrently,
// not from queueing up unboundedly. One in-flight pass per (options,
// workspace, target) is tracked here so a read that finds one already running
// for what it reads joins its race instead of starting another. A read of
// another target starts its own: a target's pass covers that target's channel
// and returns, so joining it would serve this read before its own channel synced.
// The sync itself keeps one pass running and one waiting for each channel
// (desktopSharedChannelSync.ts), so reads of many threads in a stalled channel
// wait on those two and queue no passes of their own.
const chatReadSyncInFlight = new WeakMap<CliServerOptions, Map<string, Promise<void>>>();

function chatReadSyncInFlightFor(options: CliServerOptions): Map<string, Promise<void>> {
  const existing = chatReadSyncInFlight.get(options);
  if (existing) return existing;
  const created = new Map<string, Promise<void>>();
  chatReadSyncInFlight.set(options, created);
  return created;
}

async function notifyRead(
  options: CliServerOptions,
  context: CliWorkspaceContext,
  target?: { channelId: string } | { threadId: string },
): Promise<void> {
  const inFlight = chatReadSyncInFlightFor(options);
  const key = `${context.workspaceId}\0${JSON.stringify(target ?? null)}`;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = Promise.resolve()
      .then(() => options.onRead?.(context, target))
      .catch((error) => {
        options.onError?.(error);
      })
      .finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
    inFlight.set(key, pending);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolveBudget) => {
    timer = setTimeout(resolveBudget, options.chatReadSyncBudgetMs ?? CHAT_READ_SYNC_BUDGET_MS);
  });
  // Past the budget, the read proceeds on whatever the store already has —
  // `pending` keeps running (tracked above, so a concurrent read joins it
  // instead of starting a second one) and the next read benefits from what it
  // finishes.
  await Promise.race([pending, budget]);
  clearTimeout(timer);
}

// Every verb that reads chat content before doing anything else. `moments` and
// `moment` read workspace-version history, not chat, so they sit outside it.
function isChatReadVerb(verb: CliRequest["verb"]): boolean {
  return (
    verb === "groups" ||
    verb === "threads" ||
    verb === "chatLinks" ||
    verb === "inbox" ||
    verb === "show" ||
    verb === "grep" ||
    verb === "export" ||
    verb === "fileChats" ||
    verb === "chat" ||
    verb === "groupsFull"
  );
}

// The chat/show/threads verbs name their target directly in their args — no
// resolution against the (not-yet-synced) local channel/thread list needed,
// the way the write side already resolves it. A wrong or unresolvable
// guess is harmless: syncSharedChannelsForChatTarget falls back to a plain
// pass, so this can only add coverage, never remove it.
function chatReadTarget(
  request: CliRequest,
): { channelId: string } | { threadId: string } | undefined {
  switch (request.verb) {
    case "chat":
      return "group" in request.args
        ? { channelId: request.args.group }
        : { threadId: request.args.threadId };
    case "show":
      return { threadId: request.args.target };
    case "threads":
      return { channelId: request.args.group };
    case "chatLinks":
      return "group" in request.args ? { channelId: request.args.group } : undefined;
    default:
      return undefined;
  }
}

type RunMessageLinkInput = {
  actor: CliActor;
  runId?: string;
  messageId: string;
};

// A daemon refusal carries the engine's domain code as its message.
// Two of those codes can never succeed on a retry: a malformed message or run
// id ("invalid-input"), and a run that is not in this workspace
// ("run-not-found"). Retryability does not select them — a persist failure is
// terminal too, and giving up on it would drop a recoverable link.
const PERMANENT_RUN_MESSAGE_LINK_CODES = new Set(["invalid-input", "run-not-found"]);

function isPermanentRunMessageLinkFailure(error: unknown): boolean {
  return error instanceof DaemonRefusalError && PERMANENT_RUN_MESSAGE_LINK_CODES.has(error.message);
}

async function tryRunMessageLink(
  context: CliOpenedWorkspace,
  input: RunMessageLinkInput,
  requestDeadlineMs: () => number,
): Promise<void> {
  if (input.actor !== "agent" || !input.runId) return;
  const run = await context.dispatchStore.getRunRecord(input.runId, {
    deadlineMs: requestDeadlineMs(),
  });
  if (!run || run.workspaceId !== context.workspaceId) return;
  await context.dispatchStore.recordRunMessage(
    {
      workspaceId: context.workspaceId,
      messageId: input.messageId,
      runId: input.runId,
    },
    { deadlineMs: requestDeadlineMs() },
  );
}

interface PendingRunMessageLink {
  context: CliOpenedWorkspace;
  input: RunMessageLinkInput & { runId: string };
  link: CliRunMessageLink;
  attempt: number;
  createdAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface StoredRunMessageLink extends CliRunMessageLink {
  attempt: number;
  createdAtMs: number;
}

class RunMessageLinkRecoveryQueue {
  private readonly pending = new Map<string, PendingRunMessageLink>();
  private readonly deferred = new Map<string, StoredRunMessageLink>();
  private restored = false;
  private closed = false;

  constructor(private readonly options: CliServerOptions) {}

  async restore(): Promise<void> {
    if (this.restored || this.closed) return;
    this.restored = true;
    let stored: StoredRunMessageLink[];
    try {
      const parsed = JSON.parse(readFileSync(this.persistencePath(), "utf8")) as unknown;
      if (!Array.isArray(parsed)) throw new Error("expected an array");
      stored = parsed.filter(isStoredRunMessageLink);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      this.options.onError?.(
        new Error("Could not restore pending CLI provenance links.", {
          cause: error,
        }),
      );
      return;
    }
    const workspaces = new Map(
      this.options.listWorkspaces().map((workspace) => [workspace.workspaceId, workspace]),
    );
    const restored: Array<{
      context: CliOpenedWorkspace;
      link: StoredRunMessageLink;
    }> = [];
    const contexts = new Map<string, CliOpenedWorkspace>();
    for (const link of stored.slice(0, this.maxPending())) {
      const workspace = workspaces.get(link.workspaceId);
      if (!workspace) {
        this.options.onError?.(
          new Error(
            `Could not restore CLI provenance link for unavailable workspace ${link.workspaceId}.`,
          ),
        );
        this.deferred.set(this.key(link), link);
        continue;
      }
      try {
        let context = contexts.get(link.workspaceId);
        if (!context) {
          context = await this.options.openWorkspace(workspace);
          contexts.set(link.workspaceId, context);
        }
        restored.push({ context, link });
      } catch (error) {
        this.options.onError?.(
          new Error(`Could not restore CLI provenance link for workspace ${link.workspaceId}.`, {
            cause: error,
          }),
        );
        this.deferred.set(this.key(link), link);
        continue;
      }
    }
    for (const { context, link } of restored) {
      this.add(
        context,
        {
          actor: "agent",
          runId: link.runId,
          messageId: link.messageId,
        },
        link.attempt,
        link.createdAtMs,
        false,
      );
    }
    this.persist();
  }

  enqueue(context: CliOpenedWorkspace, input: RunMessageLinkInput & { runId: string }): boolean {
    if (this.closed) return false;
    const key = this.key({
      workspaceId: context.workspaceId,
      runId: input.runId,
      messageId: input.messageId,
    });
    if (
      !this.pending.has(key) &&
      !this.deferred.has(key) &&
      this.pending.size + this.deferred.size >= this.maxPending()
    ) {
      return false;
    }
    return this.add(context, input, 0, Date.now());
  }

  private add(
    context: CliOpenedWorkspace,
    input: RunMessageLinkInput & { runId: string },
    attempt: number,
    createdAtMs: number,
    persist = true,
  ): boolean {
    const link = {
      workspaceId: context.workspaceId,
      runId: input.runId,
      messageId: input.messageId,
    };
    const key = this.key(link);
    if (this.pending.has(key)) return true;
    this.deferred.delete(key);
    const pending = {
      context,
      input,
      link,
      attempt,
      createdAtMs,
      timer: null,
    };
    this.pending.set(key, pending);
    if (persist && !this.persist()) {
      this.pending.delete(key);
      return false;
    }
    try {
      this.options.onRunMessageLinkPending?.(link);
    } catch {}
    this.schedule(key, pending);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pending.clear();
  }

  private schedule(key: string, pending: PendingRunMessageLink): void {
    if (this.closed || this.pending.get(key) !== pending) return;
    const baseDelay =
      this.options.runMessageLinkRecoveryRetryMs ??
      Math.max(250, this.options.runMessageLinkRetryMs ?? RUN_MESSAGE_LINK_RETRY_MS);
    const delay = Math.min(baseDelay * 2 ** Math.min(pending.attempt, 20), 5_000);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      void this.retry(key, pending);
    }, delay);
    pending.timer.unref?.();
  }

  private async retry(key: string, pending: PendingRunMessageLink): Promise<void> {
    if (this.closed || this.pending.get(key) !== pending) return;
    pending.attempt += 1;
    this.persist();
    try {
      await tryRunMessageLink(
        pending.context,
        pending.input,
        () => this.options.runMessageLinkDeadlineMs ?? RUN_MESSAGE_LINK_DEADLINE_MS,
      );
      if (this.closed || this.pending.get(key) !== pending) return;
      this.pending.delete(key);
      this.persist();
      this.notifySettled(pending.link);
    } catch (error) {
      if (this.closed || this.pending.get(key) !== pending) return;
      if (isPermanentRunMessageLinkFailure(error)) {
        this.pending.delete(key);
        this.persist();
        this.notifySettled(pending.link);
        return;
      }
      if (
        pending.attempt >=
          (this.options.runMessageLinkRecoveryMaxAttempts ??
            RUN_MESSAGE_LINK_RECOVERY_MAX_ATTEMPTS) ||
        Date.now() - pending.createdAtMs >=
          (this.options.runMessageLinkRecoveryMaxAgeMs ?? RUN_MESSAGE_LINK_RECOVERY_MAX_AGE_MS)
      ) {
        this.pending.delete(key);
        this.persist();
        this.notifyAbandoned(pending.link);
        return;
      }
      this.schedule(key, pending);
    }
  }

  private maxPending(): number {
    return Math.max(
      1,
      this.options.runMessageLinkRecoveryMaxPending ?? RUN_MESSAGE_LINK_RECOVERY_MAX_PENDING,
    );
  }

  private persistencePath(): string {
    return join(this.options.stateDir, RUN_MESSAGE_LINK_RECOVERY_FILE);
  }

  private key(link: CliRunMessageLink): string {
    return `${link.workspaceId}\u0000${link.runId}\u0000${link.messageId}`;
  }

  private persist(): boolean {
    const path = this.persistencePath();
    try {
      if (this.pending.size === 0 && this.deferred.size === 0) {
        rmSync(path, { force: true });
        return true;
      }
      mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
      const stored: StoredRunMessageLink[] = [
        ...this.deferred.values(),
        ...[...this.pending.values()].map(({ link, attempt, createdAtMs }) => ({
          ...link,
          attempt,
          createdAtMs,
        })),
      ];
      atomicReplaceFileSync(path, (temporaryPath) =>
        writeFileSync(temporaryPath, `${JSON.stringify(stored)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        }),
      );
      return true;
    } catch (error) {
      try {
        this.options.onError?.(
          new Error("Could not persist pending CLI provenance links.", {
            cause: error,
          }),
        );
      } catch {}
      return false;
    }
  }

  private notifySettled(link: CliRunMessageLink): void {
    try {
      this.options.onRunMessageLinkSettled?.(link);
    } catch {}
  }

  private notifyAbandoned(link: CliRunMessageLink): void {
    try {
      this.options.onRunMessageLinkAbandoned?.(link);
    } catch {}
  }
}

function isStoredRunMessageLink(value: unknown): value is StoredRunMessageLink {
  if (typeof value !== "object" || value === null) return false;
  const link = value as Partial<StoredRunMessageLink>;
  return (
    typeof link.workspaceId === "string" &&
    link.workspaceId.length > 0 &&
    typeof link.runId === "string" &&
    link.runId.length > 0 &&
    typeof link.messageId === "string" &&
    link.messageId.length > 0 &&
    typeof link.attempt === "number" &&
    Number.isSafeInteger(link.attempt) &&
    link.attempt >= 0 &&
    typeof link.createdAtMs === "number" &&
    Number.isSafeInteger(link.createdAtMs) &&
    link.createdAtMs >= 0
  );
}

const runMessageLinkRecoveryQueues = new WeakMap<CliServerOptions, RunMessageLinkRecoveryQueue>();

function runMessageLinkRecoveryQueue(options: CliServerOptions): RunMessageLinkRecoveryQueue {
  const existing = runMessageLinkRecoveryQueues.get(options);
  if (existing) return existing;
  const created = new RunMessageLinkRecoveryQueue(options);
  runMessageLinkRecoveryQueues.set(options, created);
  return created;
}

export function disposeCliServerRuntime(options: CliServerOptions): void {
  chatWaiters.get(options)?.close();
  chatWaiters.delete(options);
  runMessageLinkRecoveryQueues.get(options)?.close();
  runMessageLinkRecoveryQueues.delete(options);
}

export async function restoreCliServerRuntime(options: CliServerOptions): Promise<void> {
  await runMessageLinkRecoveryQueue(options).restore();
}

async function linkRunMessage(
  context: CliWorkspaceContext,
  input: RunMessageLinkInput,
  options: CliServerOptions,
): Promise<string | null> {
  if (input.actor !== "agent" || !input.runId) return null;
  const retryMs = options.runMessageLinkRetryMs ?? RUN_MESSAGE_LINK_RETRY_MS;
  const perRequestDeadlineMs = options.runMessageLinkDeadlineMs ?? RUN_MESSAGE_LINK_DEADLINE_MS;
  const foregroundDeadline =
    Date.now() +
    (options.runMessageLinkForegroundBudgetMs ?? RUN_MESSAGE_LINK_FOREGROUND_BUDGET_MS);
  const requestDeadlineMs = (): number => {
    const remaining = foregroundDeadline - Date.now();
    if (remaining <= 0) {
      throw new Error("CLI provenance foreground budget exhausted.");
    }
    return Math.max(1, Math.min(perRequestDeadlineMs, remaining));
  };
  let lastError: unknown;
  let attempts = 0;
  for (let attempt = 1; attempt <= RUN_MESSAGE_LINK_ATTEMPTS; attempt += 1) {
    attempts = attempt;
    try {
      await tryRunMessageLink(context, input, requestDeadlineMs);
      return null;
    } catch (error) {
      lastError = error;
      if (isPermanentRunMessageLinkFailure(error)) return null;
      const remaining = foregroundDeadline - Date.now();
      if (attempt < RUN_MESSAGE_LINK_ATTEMPTS && remaining > 0) {
        await new Promise<void>((resolveDelay) => {
          setTimeout(resolveDelay, Math.min(retryMs * attempt, remaining));
        });
        if (Date.now() >= foregroundDeadline) break;
        continue;
      }
      break;
    }
  }
  const queued = runMessageLinkRecoveryQueue(options).enqueue(context, {
    ...input,
    runId: input.runId,
  });
  const warning = queued
    ? `Message posted, but agent-run provenance could not be recorded after ${attempts} attempts; recovery will continue in the background.`
    : `Message posted, but agent-run provenance could not be recorded and the bounded recovery queue is full.`;
  try {
    options.onError?.(
      new Error(`${warning} runId=${input.runId} messageId=${input.messageId}`, {
        cause: lastError,
      }),
    );
  } catch {}
  return warning;
}

interface FileChatStart {
  path: string;
  title: string;
  body: string;
  runId?: string;
  agent?: string;
  reported?: CliReportedAgent;
}

// A comment on a file takes the path a person's does: a chat linked to the
// file, then its first message, through the one chat write module. `created`
// says whether a chat now exists, so a retry knows whether it may start one.
async function startFileChat(
  context: CliWorkspaceContext,
  input: FileChatStart,
  options: CliServerOptions,
): Promise<{ created: boolean; result: unknown }> {
  let thread: ChatThread;
  let body: string;
  try {
    body = normalizeChatMessageBody(input.body);
    thread = await options.chatWrites.createFileThread(context, {
      title: input.title,
      linkedFile: async () => {
        const objectId = await context.fileObjectIdForPath(input.path);
        if (!objectId) {
          throw new Error(
            `dohc does not track ${input.path} yet, so it cannot have chats. Only text files dohc tracks can. Try again once dohc lists the file.`,
          );
        }
        return { objectId, pathHint: input.path };
      },
    });
  } catch (error) {
    return {
      created: false,
      result: mcpFailure(error, `failed to start a chat on: ${input.path}`),
    };
  }
  let message: ChatMessage;
  try {
    message = await options.chatWrites.sendMessage(context, {
      writer: chatWriter({ ...context.writer, actor: "agent" }, input.agent, input.reported),
      threadId: thread.id,
      body,
      resolveAttachments: async () => [],
    });
  } catch (error) {
    // The chat exists now. Name it, so the caller replies there instead
    // of starting a second one.
    await notifyWrite(options, context);
    const cause = error instanceof Error ? error.message : String(error);
    return {
      created: true,
      result: {
        ok: false as const,
        reason: `dohc started chat ${thread.id} on ${input.path}, but could not post its first message (${cause}). Reply in that chat to post it.`,
      },
    };
  }
  const linkWarning = await linkRunMessage(
    context,
    {
      actor: "agent",
      ...(input.runId ? { runId: input.runId } : {}),
      messageId: message.id,
    },
    options,
  );
  await notifyWrite(options, context);
  await noticeAgentComment(context, options, {
    threadId: thread.id,
    message,
    started: true,
    path: input.path,
  });
  return {
    created: true,
    result: {
      ok: true as const,
      path: input.path,
      threadId: thread.id,
      messageId: message.id,
      ...(linkWarning ? { warning: linkWarning } : {}),
    },
  };
}

// The person learns their agent left a comment. A run dohc started ends with
// its own Notice, so its comments add none. A Notice that fails leaves the
// comment posted.
async function noticeAgentComment(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  comment: { threadId: string; message: ChatMessage; started: boolean; path: string | null },
): Promise<void> {
  if (!options.agentCommented || context.run?.runId) return;
  try {
    await options.agentCommented({
      workspaceId: context.workspaceId,
      threadId: comment.threadId,
      messageId: comment.message.id,
      started: comment.started,
      path: comment.path,
      authorName: comment.message.author.displayName,
      body: comment.message.body,
    });
  } catch (error) {
    options.onError?.(error);
  }
}

// The results of requests a caller sent with a request id, per workspace. A
// caller whose request passed the socket deadline sends it again with the same
// id and gets the first result instead of the work done twice. Kept in memory
// while dohc runs.
//
// A running request is never dropped; the socket's connection limit bounds how
// many run at once. A finished one is kept as a digest of its input and its
// small result. Past the limit the oldest finished result is dropped and only
// its id is kept, so a resend is refused instead of run again. Past that
// limit too, the oldest ids go, and only then could a very old id run again.
// The MCP tool descriptions that take a requestId state these numbers.
const REQUEST_ID_LIMITS = { results: 1_024, ids: 16_384 };

interface RememberedRequest {
  input: string;
  result: Promise<unknown>;
  finished: boolean;
}

interface WorkspaceRequests {
  requests: Map<string, RememberedRequest>;
  forgotten: Set<string>;
}

const requestMemory = new WeakMap<CliServerOptions, Map<string, WorkspaceRequests>>();

function workspaceRequests(options: CliServerOptions, workspaceId: string): WorkspaceRequests {
  let workspaces = requestMemory.get(options);
  if (!workspaces) {
    workspaces = new Map();
    requestMemory.set(options, workspaces);
  }
  let memory = workspaces.get(workspaceId);
  if (!memory) {
    memory = { requests: new Map(), forgotten: new Set() };
    workspaces.set(workspaceId, memory);
  }
  return memory;
}

function forgetOldestResults(
  memory: WorkspaceRequests,
  limits: { results: number; ids: number },
): void {
  let finished = 0;
  for (const request of memory.requests.values()) if (request.finished) finished += 1;
  for (const [requestId, request] of memory.requests) {
    if (finished <= limits.results) break;
    if (!request.finished) continue;
    memory.requests.delete(requestId);
    memory.forgotten.add(requestId);
    finished -= 1;
  }
  for (const requestId of memory.forgotten) {
    if (memory.forgotten.size <= limits.ids) break;
    memory.forgotten.delete(requestId);
  }
}

async function onceForRequestId(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  requestId: string,
  input: unknown,
  run: () => Promise<{ done: boolean; result: unknown }>,
  completion: { replayed: boolean },
): Promise<unknown> {
  const memory = workspaceRequests(options, context.workspaceId);
  // A digest, so a remembered edit does not keep its text in memory.
  const inputKey = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const remembered = memory.requests.get(requestId);
  if (remembered) {
    completion.replayed = true;
    if (remembered.input !== inputKey) {
      return {
        ok: false as const,
        reason: `request id ${requestId} was already used for a different request`,
      };
    }
    return await remembered.result;
  }
  if (memory.forgotten.has(requestId)) {
    return {
      ok: false as const,
      reason: `dohc no longer holds the result of request id ${requestId}, so it did not run it again. Read the document or the chat to see whether it happened, and send any new request with a new id.`,
    };
  }
  const started = run();
  const result = started.then((outcome) => outcome.result);
  // A retry may never come to await it.
  result.catch(() => undefined);
  const entry: RememberedRequest = { input: inputKey, result, finished: false };
  memory.requests.set(requestId, entry);
  const limits = options.requestIdLimits ?? REQUEST_ID_LIMITS;
  try {
    const outcome = await started;
    if (outcome.done) {
      // Finished results leave in the order they finished.
      entry.finished = true;
      if (memory.requests.get(requestId) === entry) {
        memory.requests.delete(requestId);
        memory.requests.set(requestId, entry);
      }
      forgetOldestResults(memory, limits);
    } else {
      memory.requests.delete(requestId);
    }
    return outcome.result;
  } catch (error) {
    memory.requests.delete(requestId);
    throw error;
  }
}

async function drawingWrite(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  completion: { replayed: boolean },
  requestId: string | undefined,
  input: unknown[],
  write: (origin: LiveDocumentEditOrigin) => Promise<DrawingWrite>,
): Promise<DrawingWrite> {
  const run = async () => {
    try {
      const result = await write(editOrigin(context.writer));
      if (result.ok) await notifyWrite(options, context);
      return { done: result.ok, result };
    } catch (error) {
      return {
        done: error instanceof LiveDocumentEditAppliedError,
        result: mcpFailure(error, `dohc could not change ${String(input[1])}.`),
      };
    }
  };
  if (requestId === undefined) return (await run()).result;
  return (await onceForRequestId(
    context,
    options,
    requestId,
    input,
    run,
    completion,
  )) as DrawingWrite;
}

// A work link for a chat message. A path names a Collection or an app by its
// folder, or else a file. A read-only workspace makes none: its references would not
// reach the owner's server.
async function makeLink(
  target: CliLinkTarget,
  context: CliWorkspaceContext,
  chats: ChatsHost,
): Promise<CliResultByVerb["link"]> {
  if (context.joined)
    throw new CliCommandError(
      "Agents can't make links in a joined workspace yet. Name the file or Group in the message instead.",
    );
  if (context.readOnly || !context.makeWorkReference)
    throw new CliCommandError("This workspace is read-only. Make links in the owning workspace.");
  const make = context.makeWorkReference;
  const made = async (kind: CliResultByVerb["link"]["kind"], input: WorkTargetInput) => {
    const reference = await make(input);
    return { reference, link: formatChatWorkReferenceToken(reference), kind };
  };
  switch (target.kind) {
    case "group": {
      const channel = resolveChannel(target.group, await loadChannels(chats));
      return made("chat", { kind: "chat", channelId: channel.engine.id });
    }
    case "thread": {
      const thread = await findThread(chats, await loadChannels(chats), target.thread);
      return made("thread", { kind: "thread", threadId: thread.thread.id });
    }
    case "message": {
      const found = await findThreadOrMessage(chats, await loadChannels(chats), target.message);
      if (!found.rootMessage) throw new CliCommandError(`no such message: ${target.message}`);
      return made("message", { kind: "message", messageId: found.rootMessage.id });
    }
    case "path": {
      const explicit = target.recordId !== undefined || target.tableId !== undefined;
      if (!explicit) {
        try {
          return await made("collection", { kind: "documentCollection", path: target.path });
        } catch {
          // A path can also name an ordinary file or a folder.
        }
        const file = await missingAsNull(() => made("file", { kind: "file", path: target.path }));
        if (file) return file;
        const size = await admitPath(context.rootPath, target.path)
          .then(({ physical }) => lstat(join(context.rootPath, physical)))
          .then((info) => (info.isFile() ? info.size : 0))
          .catch(() => 0);
        // The first one changes the workspace for good, so a person adds it.
        if (staysHere(target.path, size))
          throw new CliCommandError(
            `${target.path} is over 10 MB. Ask a person to add it to a canvas in dohc, then link it.`,
          );
      }
      const folder = await makeFolderReference(target, {
        make,
        describe: async (datasetPath) => {
          if (!context.dataset) return null;
          const described = await context
            .dataset({ action: "describe", workspaceId: context.workspaceId, datasetPath }, null)
            .catch((error: unknown) => {
              if (explicit) throw error;
              return null;
            });
          return described?.kind === "description" ? described.dataset : null;
        },
      });
      if (folder) return { ...folder, link: formatChatWorkReferenceToken(folder.reference) };
      throw new CliCommandError(
        explicit
          ? "Choose a current Data Collection folder and table."
          : `dohc could not find ${target.path}. Link a tracked file, or an app or a Collection by its folder.`,
      );
    }
  }
}

type WorkspaceWriteVerb = Exclude<
  DeclaredWriteVerb,
  UpdateRequest["verb"] | EndedCopyRequest["verb"]
>;
type DeclaredWriteRequest = Extract<CliRequest, { verb: WorkspaceWriteVerb }>;

// The relay decides each Member app change by the signed-in account's role.
async function memberAppWrite<Result extends Record<string, unknown>>(
  context: CliWorkspaceContext,
  action: keyof NonNullable<CliWorkspaceContext["memberApps"]>,
  input: unknown,
): Promise<({ ok: true } & Result) | { ok: false; reason: string }> {
  if (!context.memberApps)
    return { ok: false, reason: "Workspace apps are unavailable in this workspace." };
  try {
    return { ok: true, ...((await context.memberApps[action](input as never)) as Result) };
  } catch (error) {
    return pathFreeFailure(error, "dohc could not change workspace apps.");
  }
}

function isDeclaredWriteRequest(request: CliRequest): request is DeclaredWriteRequest {
  return (
    isDeclaredWriteVerb(request.verb) && !isUpdateRequest(request) && !isEndedCopyRequest(request)
  );
}

// `workspace` is the caller's registry entry, or null outside every workspace.
async function dispatchEndedCopy(
  request: EndedCopyRequest,
  workspace: CliRegistryWorkspace | null,
  options: CliServerOptions,
): Promise<unknown> {
  const failed = (reason: string) => ({ ok: false as const, code: "failed" as const, reason });
  if (!options.endedCopies) return failed("Copies of ended shares are unavailable here.");
  // A command run from inside a copy would hold the folder it moves, and an
  // agent working in someone's share is not the person who keeps the list.
  if (workspace?.readOnly)
    return failed("Run this from a folder outside every share, such as your own workspace.");
  const { copyId } = request.args;
  if (request.verb === "endedCopyPreview") return options.endedCopies.preview({ copyId });
  const input = { copyId, previewToken: request.args.previewToken };
  return request.verb === "endedCopyTrash"
    ? options.endedCopies.trash(input)
    : options.endedCopies.keep(input);
}

// `workspace` is the caller's registry entry, or null outside every workspace.
async function dispatchUpdate(
  request: UpdateRequest,
  workspace: CliRegistryWorkspace | null,
  options: CliServerOptions,
  runSecret: string | undefined,
): Promise<unknown> {
  const updates = options.updates;
  if (!updates) return { ok: false as const, reason: "Updating dohc is unavailable here." };
  const updateRule = request.verb === "updateRestart" ? "updateRestart" : "update";
  if (agentRunActive(updateRule, { runSecret }, options))
    return { ok: false as const, reason: AGENT_RUN_REFUSED[updateRule] };
  if (workspace?.readOnly)
    return {
      ok: false as const,
      reason:
        "Only the owner of this computer's dohc can update it. Run it from your own workspace's folder.",
    };
  try {
    if (request.verb === "updateCheck") {
      const { checked, state } = await updates.check();
      return { ok: true as const, checked, state };
    }
    const result =
      request.verb === "updateDownload"
        ? await updates.download()
        : await answerWithin(updates.install(), UPDATE_RESTART_ANSWER_MS);
    if (!result)
      return {
        ok: false as const,
        reason:
          "dohc is still waiting for someone to choose in its window. It restarts if they choose Restart.",
      };
    if (result.accepted) return { ok: true as const, state: result.state };
    return {
      ok: false as const,
      reason: result.cancelled
        ? "A dohc window kept dohc open to protect unsaved work."
        : [result.reason ?? result.state.message, result.state.installCommand]
            .filter(Boolean)
            .join(" "),
      state: result.state,
      ...(result.cancelled ? { cancelled: true } : {}),
    };
  } catch (error) {
    return mcpFailure(error, "dohc could not update.");
  }
}

async function answerWithin<Result>(work: Promise<Result>, ms: number): Promise<Result | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The socket handler of each declared write. The type requires one for each
// verb. The received-share, read-only, run, and caller-folder rules have
// already run; a handler keeps the checks only it can make.
const DECLARED_WRITERS: {
  readonly [Verb in WorkspaceWriteVerb]: (
    request: Extract<CliRequest, { verb: Verb }>,
    context: CliWorkspaceContext,
    options: CliServerOptions,
    completion: { replayed: boolean },
  ) => Promise<z.input<DeclaredWriteOf<Verb>["socket"]["result"]>>;
} = {
  // Try again, for anyone who may post in the conversation: the same
  // checks a reply makes, then the same two-attempt limit the chat's button
  // keeps.
  chatRetry: async (request, context, options) => {
    if (!options.chatRuns)
      return { ok: false as const, reason: "Agent runs are not available here." };
    const { threadId } = await readReplyThread(
      context,
      chatsHost(context, options),
      request.args.thread,
    );
    await options.chatWrites.assertMayPost(context, threadId);
    const { failedRun } = await options.chatRuns.dispatchStateForThread(
      context.workspaceId,
      threadId,
    );
    if (!failedRun)
      return { ok: false as const, reason: "No agent request in this conversation has stopped." };
    if (!failedRun.retryable) {
      const nextStep = failedRun.nextStep ? ` ${nextStepWords(failedRun.nextStep, undefined)}` : "";
      return { ok: false as const, reason: `${failedRun.words} It can't run again.${nextStep}` };
    }
    try {
      if (
        !(await options.chatRuns.retryStoppedRun(context.workspaceId, threadId, failedRun.runId))
      ) {
        return {
          ok: false as const,
          reason: "This request can't run again now. Check dohc chat show for its state.",
        };
      }
    } catch (error) {
      return mcpFailure(error, "dohc could not run this request again.");
    }
    await notifyWrite(options, context);
    return { ok: true as const, status: "queued" as const, threadId: cliThreadId(threadId) };
  },
  restoreProtectedCopy: async (request, context, options) => {
    const keptCopies = context.keptCopies;
    if (!keptCopies) return keptCopiesUnavailable();
    try {
      // Protected History names no author, so the summary says an agent
      // restored it; every socket edit is an agent's.
      const restored = await keptCopies.restoreProtected(request.args.id, "agent");
      await notifyWrite(options, context);
      return { ok: true as const, ...restored };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not restore the kept change.");
    }
  },
  automationApply: async (request, context, options) => {
    if (context.connected !== undefined)
      return {
        ok: false as const,
        reason:
          "Connected agents cannot apply a run's changes. Apply it from the automation's runs in dohc, or the owner's local CLI.",
      };
    if (agentRunActive("applyRun", context, options))
      return { ok: false as const, reason: AGENT_RUN_REFUSED.applyRun };
    if (context.readOnly) return { ok: false as const, reason: SHARED_VIEW_AUTOMATIONS };
    const automations = context.automations;
    if (!automations)
      return { ok: false as const, reason: "automations are not available in this workspace" };
    try {
      const automationId = await automations.automationIdAt(
        request.args.path,
        request.args.automation,
      );
      if (automationId === null)
        return {
          ok: false as const,
          reason: `"${request.args.path}" is not a Collection in this workspace.`,
        };
      const applied = await automations.apply({
        automationId,
        claimId: request.args.run,
        recordId: request.args.recordId,
        field: request.args.field,
      });
      return applied.status === "refused"
        ? { ok: false as const, reason: applied.reason }
        : { ok: true as const, ...applied };
    } catch (error) {
      return mcpFailure(error, `failed to reach the runs of ${request.args.automation}`);
    }
  },
  undoAgentRun: async (request, context, options) => {
    if (request.args.actor !== "agent") {
      return {
        ok: false as const,
        reason: `An Undo through the CLI socket is recorded as an agent's; send actor "agent".`,
      };
    }
    if (context.connected !== undefined) {
      return {
        ok: false as const,
        reason:
          "Connected agents cannot undo an agent run. Undo from desktop History or the owner's local CLI.",
      };
    }
    if (agentRunActive("undoRun", context, options))
      return { ok: false as const, reason: AGENT_RUN_REFUSED.undoRun };
    if (!context.agentRunUndo) {
      return { ok: false as const, reason: "Agent run undo is unavailable." };
    }
    try {
      const result = await context.agentRunUndo(
        request.args.agentRunId,
        request.args.planToken,
        editOrigin(context.writer),
        ...(request.args.kind !== undefined ? ([request.args.kind] as const) : []),
      );
      return { ok: true as const, ...result };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not undo this agent run.");
    }
  },
  inboxAdd: async (request, context, options) => {
    if (!context.inbox)
      return { ok: false as const, reason: "The Incoming folder is unavailable." };
    try {
      const isAgent = request.args.actor === "agent";
      const origin = isAgent ? editOrigin(context.writer) : null;
      const result = await context.inbox.add(
        {
          ...(request.args.title !== undefined ? { title: request.args.title } : {}),
          ...(request.args.body !== undefined ? { body: request.args.body } : {}),
          ...(request.args.url !== undefined ? { url: request.args.url } : {}),
          ...(request.args.kind !== undefined ? { kind: request.args.kind } : {}),
        },
        isAgent ? "agent" : "cli",
        origin,
      );
      await notifyWrite(options, context);
      return { ok: true as const, ...result };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not add this item to Incoming.");
    }
  },
  inboxArchive: async (request, context, options) => {
    if (!context.inbox)
      return { ok: false as const, reason: "The Incoming folder is unavailable." };
    try {
      refusePathColon(request.args.item);
      const origin = request.args.actor === "agent" ? editOrigin(context.writer) : null;
      const result = await context.inbox.archive({ item: request.args.item }, origin);
      await notifyWrite(options, context);
      return { ok: true as const, ...result };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not archive this Incoming item.");
    }
  },
  inboxMove: async (request, context, options) => {
    if (!context.inbox)
      return { ok: false as const, reason: "The Incoming folder is unavailable." };
    try {
      refusePathColon(request.args.item);
      refusePathColon(request.args.targetFolder);
      const origin = request.args.actor === "agent" ? editOrigin(context.writer) : null;
      const result = await context.inbox.move(
        { item: request.args.item, targetFolder: request.args.targetFolder },
        origin,
      );
      await notifyWrite(options, context);
      return { ok: true as const, ...result };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not move this Incoming item.");
    }
  },
  automationUseServer: async (request, context, options) => {
    const refused = ownerSetupRefusal(context, options);
    if (refused) return { ok: false as const, reason: refused };
    const { generation } = request.args;
    try {
      const before = await options.agentSetup!.readHost(context.workspaceId);
      if (before.kind !== "relay")
        return {
          ok: false as const,
          reason:
            before.kind === "note"
              ? before.message
              : "Automations move to the server only in a synced workspace. Turn on sync first.",
        };
      if (!before.computers.some((computer) => computer.kind === "server"))
        return { ok: false as const, reason: AUTOMATION_SERVER_OFF };
      if (before.generation !== generation)
        return {
          ok: false as const,
          reason: `The automation host is at generation ${before.generation}, not ${generation}. Read it again with dohc automation host.`,
        };
      const after =
        before.hostInstallId === AUTOMATION_SERVER_INSTALL_ID
          ? before
          : await options.agentSetup!.useServer(context.workspaceId, generation);
      if (after.kind === "note") return { ok: false as const, reason: after.message };
      if (after.kind !== "relay" || after.hostInstallId !== AUTOMATION_SERVER_INSTALL_ID)
        return {
          ok: false as const,
          reason:
            "Another computer changed the automation host first. Read it again with dohc automation host.",
        };
      const handoverFrom =
        after.handoverFrom === null
          ? null
          : (after.computers.find((computer) => computer.installId === after.handoverFrom)?.label ??
            after.handoverFrom);
      return {
        ok: true as const,
        outcome:
          handoverFrom !== null
            ? ("handover-pending" as const)
            : after === before
              ? ("already-server" as const)
              : ("moved" as const),
        generation: after.generation,
        handoverFrom,
      };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not move automations to the server.");
    }
  },
  webhookCreate: async (request, context, options) => {
    const refused = ownerSetupRefusal(context, options);
    if (refused) return { ok: false as const, reason: refused };
    try {
      const { webhook, endpointUrl } = await options.agentSetup!.createWebhook(
        context.workspaceId,
        {
          name: request.args.name,
          collectionPath: request.args.collection,
          ...(request.args.form ? { form: request.args.form } : {}),
          ...(request.args.signing ? { signing: request.args.signing } : {}),
          ...(request.args.eventTypes ? { eventTypes: request.args.eventTypes } : {}),
          ...(request.args.action ? { action: request.args.action } : {}),
        },
      );
      return { ok: true as const, webhook, endpointUrl };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not create this incoming webhook.");
    }
  },
  webhookUpdate: async (request, context, options) => {
    const refused = ownerSetupRefusal(context, options);
    if (refused) return { ok: false as const, reason: refused };
    const { webhookId, name, paused, signing, eventTypes } = request.args;
    const changes = { name, paused, signing, eventTypes };
    if (Object.values(changes).every((value) => value === undefined))
      return {
        ok: false as const,
        reason: "Provide a new name, paused state, signing secret, or event types.",
      };
    try {
      const state = await options.agentSetup!.updateWebhook(context.workspaceId, {
        webhookId,
        ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)),
      });
      const webhook =
        state.kind === "ready"
          ? state.webhooks.find((row) => row.webhookId === webhookId)
          : undefined;
      if (!webhook)
        return { ok: false as const, reason: "dohc could not read the updated webhook." };
      return { ok: true as const, webhook };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not update this incoming webhook.");
    }
  },
  webhookRotate: async (request, context, options) => {
    const refused = ownerSetupRefusal(context, options);
    if (refused) return { ok: false as const, reason: refused };
    try {
      const { webhook, endpointUrl } = await options.agentSetup!.rotateWebhook(
        context.workspaceId,
        request.args.webhookId,
      );
      return { ok: true as const, webhook, endpointUrl };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not rotate this incoming webhook.");
    }
  },
  webhookDelete: async (request, context, options) => {
    const refused = ownerSetupRefusal(context, options);
    if (refused) return { ok: false as const, reason: refused };
    const { webhookId } = request.args;
    try {
      if (!(await options.agentSetup!.deleteWebhook(context.workspaceId, webhookId)))
        return {
          ok: false as const,
          reason: `No incoming webhook ${webhookId} in this workspace.`,
        };
      return { ok: true as const, webhookId };
    } catch (error) {
      return pathFreeFailure(error, "dohc could not delete this incoming webhook.");
    }
  },
  memberAppShare: (request, context) => memberAppWrite(context, "share", request.args),
  memberAppFork: (request, context) => memberAppWrite(context, "fork", request.args),
  memberAppPromote: (request, context) => memberAppWrite(context, "promote", request.args),
  memberAppWithdraw: (request, context) => memberAppWrite(context, "withdraw", request.args),
  memberAppSharing: (request, context) => memberAppWrite(context, "sharing", request.args),
  drawingCreate: async (request, context, options, completion) => {
    const drawings = context.drawings;
    if (!drawings) return { ok: false as const, reason: "Drawings are unavailable." };
    const validated = validateUserMaterializePath(request.args.path, {
      platform: process.platform,
    });
    if (!validated.ok) return cliPathRejected(validated.reason, request.args.path);
    const path = validated.normalized;
    if (isSecretPath(path)) return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
    if (liveDocumentKindForPath(path) !== "scene")
      return { ok: false as const, reason: `a drawing path ends in .excalidraw: ${path}` };
    const elements = request.args.elements ?? [];
    return await drawingWrite(
      context,
      options,
      completion,
      request.args.requestId,
      ["create", path, elements],
      (origin) => drawings.create({ path, elements, origin }),
    );
  },
  canvasUpdate: ({ args: { widgetId, revision, canvas, view, bounds } }, context, options) =>
    updateWidget(context, options, { widgetId, revision, canvas, view, bounds }),
  canvasRemove: ({ args: { widgetId, revision, canvas } }, context, options) =>
    removeWidget(context, options, { widgetId, revision, canvas }),
  drawingEdit: async (request, context, options, completion) => {
    const drawings = context.drawings;
    if (!drawings) return { ok: false as const, reason: "Drawings are unavailable." };
    const { path: requested, requestId, ...edit } = request.args;
    const validated = validateUserWritePath(requested);
    if (!validated.ok) return cliPathRejected(validated.reason, requested);
    const path = validated.normalized;
    if (isSecretPath(path)) return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
    return await drawingWrite(
      context,
      options,
      completion,
      requestId,
      ["edit", path, edit],
      (origin) => drawings.edit({ path, edit, origin }),
    );
  },
  liveResume: async (request, context, options) => {
    const live = context.liveDocuments;
    if (!live || context.readOnly) return liveDocumentsUnavailable();
    try {
      const resumed = await live.resume(request.args.path, liveAuthor(context.writer));
      await notifyWrite(options, context);
      return {
        ok: true as const,
        path: request.args.path,
        ...(resumed.already ? { already: true as const } : {}),
        ...(resumed.ended ? { ended: true as const } : {}),
      };
    } catch (error) {
      return mcpFailure(error, `failed to resume live editing for ${request.args.path}`);
    }
  },
};

// The Group `dohc members group` names, by its wire id: an ordinary Group,
// never General, a direct message or an agent's chat.
async function membersGroup(
  chats: ChatsHost,
  input: string,
): Promise<{ name: string; wireId: string }> {
  const channel = resolveChannel(input, await loadChannels(chats));
  const wireId =
    channel.engine.kind === "channel"
      ? await chats.store.getChannelWireId({
          workspaceId: chats.workspaceId,
          channelId: channel.engine.id,
        })
      : null;
  if (
    wireId === null ||
    wireId === GENERAL_CHANNEL_WIRE_ID ||
    agentIdForChannelWireId(wireId) !== null
  )
    throw new CliCommandError(`${channel.cli.name} has no Group access rule.`);
  return { name: channel.cli.name, wireId };
}

async function dispatchWorkspace(
  request: CliRequest,
  context: CliWorkspaceContext,
  options: CliServerOptions,
  completion: { replayed: boolean },
): Promise<unknown> {
  if (
    request.verb === "reply" &&
    request.args.choose !== undefined &&
    request.args.resolve === undefined
  ) {
    throw new CliCommandError("--choose needs --resolve <message>");
  }
  if (isDeclaredWriteRequest(request)) {
    const write = DECLARED_WRITERS[request.verb] as (
      request: DeclaredWriteRequest,
      context: CliWorkspaceContext,
      options: CliServerOptions,
      completion: { replayed: boolean },
    ) => Promise<unknown>;
    return write(request, context, options, completion);
  }
  const chats = chatsHost(context, options);
  switch (request.verb) {
    case "canvasPlace":
      return roomCanvas(context, options, {
        reference: request.args.reference,
        ...(request.args.canvas !== undefined ? { canvas: request.args.canvas } : {}),
        ...(request.args.view !== undefined ? { view: request.args.view } : {}),
        ...(request.args.bounds !== undefined ? { bounds: request.args.bounds } : {}),
      });
    case "link":
      return await makeLink(request.args.target, context, chats);
    case "notices": {
      if (!options.notices) throw new CliCommandError("Notices are unavailable.");
      // Only where a row opens is a path. Its title and text stay as sent.
      const paths = await callerPaths(context, request.args.cwd);
      const opensChat = ({ opens, createdAtMs }: AgentNotice) =>
        opens?.to === "chat"
          ? { threadId: opens.thread, messageId: opens.message, madeAtMs: createdAtMs }
          : undefined;
      const notices = await agentRows(
        await roomRows(await options.notices(context.workspaceId), context.roomReads, opensChat),
        context,
        opensChat,
      );
      return {
        notices: notices.map(({ opens, ...notice }) => ({
          ...notice,
          opens:
            opens &&
            (opens.to === "chat" ? cliNoticeOpens(opens) : (paths.result(opens) as CliNoticeOpens)),
        })),
      };
    }
    case "stopSync":
      if (context.readOnly || !context.stopSync)
        throw new CliCommandError("Open the owning workspace to stop its sync.");
      return context.stopSync(
        context.writer.actor === "agent"
          ? liveAuthor(context.writer, request.args.agent)
          : undefined,
      );
    case "shareCopy":
      if (context.readOnly || !context.shareCopy)
        throw new CliCommandError("Share copy details require the owning workspace.");
      return context.shareCopy({ shareId: request.args.shareId, grantId: request.args.grantId });
    case "shareAgents":
      if (context.readOnly || !context.shareLinkAgents)
        throw new CliCommandError("Open the owning workspace to list a link's agents.");
      return context.shareLinkAgents.list({
        shareId: request.args.shareId,
        grantId: request.args.grantId,
        ...(request.args.cursor === undefined ? {} : { cursor: request.args.cursor }),
      });
    case "shareDisconnect":
      if (context.readOnly || !context.shareLinkAgents)
        throw new CliCommandError("Open the owning workspace to disconnect a link's agent.");
      return context.shareLinkAgents.disconnect({
        shareId: request.args.shareId,
        grantId: request.args.grantId,
        connectionId: request.args.connectionId,
      });
    case "shareCanvas":
      return shareCanvas(context, {
        canvas: request.args.canvas,
        to: request.args.to,
        level: request.args.level,
        ...(request.args.lists ? { lists: request.args.lists } : {}),
        ...(request.args.collections ? { collections: request.args.collections } : {}),
      });
    case "shareLevel":
    case "shareEnd": {
      if (context.readOnly || !context.canvasShares)
        throw new CliCommandError("Open the original workspace to change its shares.");
      const grant = { shareId: request.args.shareId, grantId: request.args.grantId };
      return request.verb === "shareLevel"
        ? context.canvasShares.setLevel({ ...grant, level: request.args.level })
        : context.canvasShares.end(grant);
    }
    case "members": {
      // A joined workspace reaches the owner's Members with the person's own
      // account. Any other share view has none.
      if ((context.readOnly && !context.joined) || !context.members)
        throw new CliCommandError("Open the original workspace to manage its members.");
      const asked = request.args.request;
      if (asked.action === "deleteMessage") {
        const { threadId, beforeSend } = await agentDelete(options, context, asked.messageId);
        return context.members({ ...asked, threadId: threadId ?? asked.threadId }, { beforeSend });
      }
      if (asked.action !== "group") return context.members(asked);
      const group = await membersGroup(chats, asked.group);
      const result = await context.members({ ...asked, group: group.wireId });
      if (result.status !== "ready") return result;
      if (result.view.groupRules === null)
        throw new CliCommandError("Only the owner and admins see a Group's access.");
      return {
        status: "group",
        name: group.name,
        level:
          result.view.groupRules.find((rule) => rule.channelWireId === group.wireId)?.level ?? null,
        memberLevel: result.view.memberLevel,
      };
    }
    case "accessRefresh":
      if (!context.access) throw new CliCommandError("Access observations are unavailable.");
      return context.access.refresh();
    case "accessObject":
      if (!context.access) throw new CliCommandError("Access observations are unavailable.");
      return context.access.object(request.args);
    case "accessSharing":
      if (!context.access) throw new CliCommandError("Access observations are unavailable.");
      return context.access.sharing(request.args);
    case "appPublication": {
      if (
        (context.readOnly &&
          !(context.personalApps && PERSONAL_APP_ACTIONS.has(request.args.request.action)) &&
          // Any received share verifies its apps offline.
          request.args.request.action !== "verifyFrontend") ||
        !context.appPublication
      )
        throw new CliCommandError("App publication requires the owning workspace.");
      if (request.args.request.workspaceId !== context.workspaceId)
        throw new CliCommandError(
          "workspaceId does not match this workspace. Read workspaceId from .dohc/manifest.json or dohc_list_workspaces.",
        );
      const appRequest = request.args.request;
      // What publishes an app is owner-only (socketAdmission.ts), except the
      // Room build that places it on the canvas for its owner's review.
      const roomBuild =
        context.inRoomRun &&
        context.run &&
        context.writer.actor === "agent" &&
        ROOM_BUILD_ACTIONS.has(appRequest.action);
      if (
        !roomBuild &&
        context.inRoomRun &&
        ["approve", "approveStaged", "createLink", "updateIsland"].includes(appRequest.action)
      )
        throw new CliCommandError(ROOM_IS_WORKING);
      if (context.chainedRun || context.writer.agent.depth > 0)
        throw new CliCommandError("Automations cannot use app publication.");
      const agent =
        context.writer.actor === "agent"
          ? {
              kind: "agent" as const,
              label:
                "agentLabel" in request.args.request
                  ? (request.args.request.agentLabel ?? null)
                  : null,
              labelSource: "agent-declared" as const,
            }
          : null;
      const publish = context.appPublication;
      if (roomBuild)
        return withRoomLayout(context, options, async (_layout, _folder, check, build) => {
          const result = await publish(appRequest, agent, build);
          check();
          return { result };
        });
      return context.inRoomRun
        ? publish(appRequest, agent, { room: true })
        : publish(appRequest, agent);
    }
    case "dataset": {
      if (request.args.request.action === "export" && !request.args.request.savePath)
        throw new CliCommandError("Collection export requires an explicit savePath.");
      const action = request.args.request.action;
      if (context.inRoomRun && (action === "setGrant" || action === "setDefaults"))
        throw new CliCommandError(ROOM_IS_WORKING);
      // Grants are owner-only everywhere (socketAdmission.ts). Approving in
      // another person's workspace is too.
      if (context.readOnly && (action === "approve" || action === "approveMigration"))
        refuseOwnerOnlyIn(context, options);
      const byId = isReceivedListRequest(request.args.request);
      if (
        !context.dataset ||
        (byId && (!context.readOnly || context.joined)) ||
        (context.readOnly &&
          !byId &&
          !(
            context.joined &&
            (ADMIN_READS.has(action)
              ? context.admin?.() === true
              : DATASET_ADMIN_ACTIONS.has(action) || action === "types")
          ))
      )
        throw new CliCommandError("Collections require the owning workspace.");
      if (request.args.request.workspaceId !== context.workspaceId)
        throw new CliCommandError(
          "workspaceId does not match this workspace. Read workspaceId from .dohc/manifest.json or dohc_list_workspaces.",
        );
      if (
        request.args.request.action === "approve" ||
        request.args.request.action === "approveMigration"
      ) {
        const invocationAgent = datasetAgent(context.writer);
        const result = await context.dataset(
          request.args.request,
          invocationAgent
            ? {
                ...invocationAgent,
                approvalAgent: {
                  kind: "agent",
                  label: request.args.request.agentLabel ?? null,
                  labelSource: "agent-declared",
                },
              }
            : null,
        );
        if (result.kind === "migrated" && context.inRoomRun && context.run)
          advanceCreatedList(context, options, result.revision);
        return result;
      }
      const dataset = context.dataset;
      const input = request.args.request;
      if (context.inRoomRun && context.run && input.action === "create")
        return withRoomLayout(context, options, async (_layout, _folder, check, build) => {
          const result = await dataset(input, datasetAgent(context.writer));
          check();
          if (result.kind === "approved")
            build.created.set(result.revision.datasetId, result.revision.revisionSha256);
          return { result };
        });
      return dataset(input, datasetAgent(context.writer));
    }
    case "ownerAppResponses": {
      if (context.readOnly || !context.ownerAppResponses)
        throw new CliCommandError("App responses require the owning workspace.");
      if (request.args.request.workspaceId !== context.workspaceId)
        throw new CliCommandError(
          "workspaceId does not match this workspace. Read workspaceId from .dohc/manifest.json or dohc_list_workspaces.",
        );
      return context.ownerAppResponses(
        request.args.request,
        context.writer.actor === "agent" ? editOrigin(context.writer) : null,
      );
    }
    case "moments": {
      const includeFiles = request.args.includeFiles ?? false;
      const sinceMs = request.args.sinceMs;
      const limit = Math.min(
        LIST_MOMENTS_HARD_LIMIT,
        Math.max(1, Math.floor(request.args.limit ?? 50)),
      );
      if (request.args.path !== undefined && request.args.pathPrefix !== undefined) {
        throw new CliCommandError("pass either path or pathPrefix, not both");
      }
      // A path narrows the list to that file's own history, across renames.
      let objectId: string | undefined;
      if (request.args.path !== undefined) {
        const path = await workspaceRelativePath(
          context,
          request.args.cwd,
          request.args.path,
          "file",
        );
        objectId = (await context.fileObjectIdForPath(path)) ?? undefined;
        if (!objectId)
          throw new CliCommandError(`file is not a tracked workspace file: ${request.args.path}`);
      }
      let pathPrefix: string | undefined;
      if (request.args.pathPrefix !== undefined) {
        const normalized = request.args.pathPrefix.trim().replace(/\/+$/u, "");
        if (
          normalized.length === 0 ||
          !isSafeRelativePath(normalized) ||
          isDohcMetadataPath(normalized)
        ) {
          throw new CliCommandError(`invalid pathPrefix: ${request.args.pathPrefix}`);
        }
        if (isSharedWithMePath(normalized)) {
          throw new CliCommandError(
            "mounted shared folders under shared-with-me/ do not have local workspace history",
          );
        }
        pathPrefix = normalized;
      }
      const moments = await context.listMoments({
        limit: LIST_MOMENTS_HARD_LIMIT,
        ...(objectId ? { objectId } : {}),
        ...(pathPrefix ? { pathPrefix } : {}),
      });
      // An empty list would say this workspace has no History.
      if (!Array.isArray(moments)) return historyPolicyUnreadable(moments);
      const selectedMoments =
        sinceMs === undefined ? moments : moments.filter((moment) => moment.recordedAtMs > sinceMs);
      const merged = selectedMoments
        .map((moment) => rawMomentSummary(moment, includeFiles))
        .sort(
          (left, right) =>
            right.recordedAtMs - left.recordedAtMs || left.id.localeCompare(right.id),
        );
      const selected = merged.slice(0, limit);
      return {
        changes: selected,
        count: selected.length,
        totalAvailable: merged.length,
        hasMore: merged.length > selected.length,
        cursorMs: selected.reduce((max, entry) => Math.max(max, entry.recordedAtMs), sinceMs ?? 0),
      };
    }

    case "moment": {
      const moment = await context.readMoment(request.args.id);
      if (moment && "status" in moment) {
        return moment.status === "untracked"
          ? {
              ok: false as const,
              status: "untracked" as const,
              reason: `change ${request.args.id} is hidden because History no longer tracks its file`,
            }
          : historyPolicyUnreadable(moment);
      }
      if (!moment) {
        return {
          ok: false as const,
          reason: `change not found: ${request.args.id}`,
        };
      }
      return {
        ok: true as const,
        change: {
          ...rawMomentSummary(moment, true),
          before: moment.payload.before,
          after: moment.payload.after,
        },
      };
    }

    case "fileChats":
      return listFileChats(chats, request.args.path, process.platform);

    case "chat":
      return readChat(chats, request.args);

    case "groupsFull":
      return listGroupsWithThreads(chats);

    case "collectionQuery": {
      const collections = context.collections;
      if (!collections) return collectionsUnavailable();
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) {
        return cliPathRejected(validated.reason, request.args.collectionPath);
      }
      try {
        const args = request.args;
        const result = await collections.query({
          collectionPath: validated.normalized,
          ...(args.filter !== undefined
            ? {
                filter: {
                  field: args.filter.field,
                  operator: args.filter.operator,
                  value: decodeCollectionValue(args.filter.value),
                },
              }
            : {}),
          ...(args.sort !== undefined ? { sort: args.sort } : {}),
          ...(args.groupBy !== undefined ? { groupBy: args.groupBy } : {}),
          ...(args.resolveRelations !== undefined
            ? { resolveRelations: args.resolveRelations }
            : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.cursor !== undefined ? { cursor: decodedCollectionCursor(args.cursor) } : {}),
        });
        const versionError = collectionVersionError(
          result.collection.reasons,
          `${validated.normalized}/collection.yaml`,
        );
        if (versionError) return { ok: false as const, reason: versionError };
        return {
          ok: true as const,
          collection: cliCollection(result.collection),
          records: result.records.map(encodedCollectionRecord),
          groups:
            result.groups === null
              ? null
              : result.groups.map((group) => ({
                  value: encodeCollectionValue(group.value),
                  records: group.records.map(encodedCollectionRecord),
                })),
          nextCursor:
            result.nextCursor === null ? null : encodedCollectionCursor(result.nextCursor),
        };
      } catch (error) {
        return mcpFailure(error, `failed to query collection: ${request.args.collectionPath}`);
      }
    }

    case "collectionRecord": {
      const collections = context.collections;
      if (!collections) return collectionsUnavailable();
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) {
        return cliPathRejected(validated.reason, request.args.collectionPath);
      }
      try {
        const result = await collections.getRecord({
          collectionPath: validated.normalized,
          recordId: request.args.recordId,
          historyLimit: request.args.historyLimit,
          ...(request.args.beforeHistoryId !== undefined
            ? { beforeHistoryId: request.args.beforeHistoryId }
            : {}),
        });
        const versionError = collectionVersionError(
          result.collection.reasons,
          `${validated.normalized}/collection.yaml`,
        );
        if (versionError) return { ok: false as const, reason: versionError };
        return {
          ok: true as const,
          collection: cliCollection(result.collection),
          record: encodedCollectionRecord(result.record),
          history: result.history.map((entry) => ({
            historyId: entry.historyId,
            field: entry.field,
            previous: {
              present: entry.previous.present,
              value: encodeCollectionValue(entry.previous.value),
            },
            next: {
              present: entry.next.present,
              value: encodeCollectionValue(entry.next.value),
            },
            authorOriginId: entry.authorOriginId,
            actorKind: entry.actorKind,
            onBehalfOf: entry.onBehalfOf,
            depth: entry.depth,
            recordedAtMs: entry.recordedAtMs,
            automationRun: entry.automationRun,
            linkAuthor: entry.linkAuthor,
          })),
        };
      } catch (error) {
        // Unsupported schemas have no record bindings, so getRecord can fail
        // before returning the collection diagnostic.
        try {
          const result = await collections.query({
            collectionPath: validated.normalized,
            limit: 1,
          });
          const versionError = collectionVersionError(
            result.collection.reasons,
            `${validated.normalized}/collection.yaml`,
          );
          if (versionError) return { ok: false as const, reason: versionError };
        } catch {
          // Preserve the original read failure if the schema is unavailable too.
        }
        return mcpFailure(error, `failed to read record: ${request.args.recordId}`);
      }
    }

    case "collectionSetFields": {
      const collections = context.collections;
      if (!collections) return collectionsUnavailable();
      if (request.args.actor !== "agent")
        return { ok: false as const, reason: EDIT_AS_AGENT_REFUSAL };
      // A write-mode check: the seam opens the record's live session, so
      // the path must clear the same floor every other CLI write clears.
      const validated = validateUserWritePath(request.args.recordPath);
      if (!validated.ok) {
        return cliPathRejected(validated.reason, request.args.recordPath);
      }
      try {
        const outcome = await collections.writes.setFields({
          recordPath: validated.normalized,
          fields: request.args.fields,
          author: changeAuthor(context.writer, options.localUserDisplayName()),
        });
        return { ok: true as const, recordPath: outcome.path };
      } catch (error) {
        return mcpFailure(error, `failed to set fields on: ${request.args.recordPath}`);
      }
    }

    case "collectionCreateRecord": {
      const collections = context.collections;
      if (!collections) return collectionsUnavailable();
      if (request.args.actor !== "agent")
        return { ok: false as const, reason: CREATE_AS_AGENT_REFUSAL };
      const collectionValidated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!collectionValidated.ok) {
        return cliPathRejected(collectionValidated.reason, request.args.collectionPath);
      }
      // The record materializes as a new file, so the joined spelling must
      // pass the stricter materialization rules before the seam sees it.
      const recordValidated = validateUserMaterializePath(
        `${collectionValidated.normalized}/${request.args.name}.md`,
        { platform: process.platform },
      );
      if (!recordValidated.ok) {
        return cliPathRejected(
          recordValidated.reason,
          `${request.args.collectionPath}/${request.args.name}.md`,
        );
      }
      try {
        const outcome = await collections.writes.createRecord({
          collectionPath: collectionValidated.normalized,
          name: request.args.name,
          recordId: request.args.recordId,
          fields: request.args.fields,
          author: changeAuthor(context.writer, options.localUserDisplayName()),
        });
        if ("kind" in outcome)
          return { ok: false as const, reason: creationPartialMessage(outcome), partial: outcome };
        return {
          ok: true as const,
          recordId: outcome.recordId,
          recordPath: outcome.path,
          ...(outcome.kept ? { kept: outcome.kept } : {}),
        };
      } catch (error) {
        return mcpFailure(error, `failed to create a record in: ${request.args.collectionPath}`);
      }
    }

    case "automationList":
    case "automationSwitch": {
      const automations = context.automations;
      if (!automations?.list || !automations.switch)
        return { ok: false, reason: "Automation controls are unavailable in this workspace." };
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.collectionPath);
      try {
        if (request.verb === "automationList")
          return { ok: true, definitions: await automations.list(validated.normalized) };
        const { automation, enabled, expectedContentHash, reformat, submitId } = request.args;
        const result = await automations.switch(validated.normalized, {
          automation,
          enabled,
          expectedContentHash,
          reformat,
          submitId,
        });
        if (result.status === "written") await notifyWrite(options, context);
        return { ok: true, result };
      } catch (error) {
        return mcpFailure(error, "dohc could not read or switch this automation.");
      }
    }

    case "automationRuns":
    case "automationRun":
    case "automationRetry": {
      if (context.readOnly) return { ok: false as const, reason: SHARED_VIEW_AUTOMATIONS };
      const automations = context.automations;
      if (!automations)
        return { ok: false as const, reason: "automations are not available in this workspace" };
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.collectionPath);
      if (isSharedWithMePath(validated.normalized)) {
        return { ok: false as const, reason: SHARED_AUTOMATION_HISTORY_REASON };
      }
      try {
        const automationId = await automations.automationIdAt(
          validated.normalized,
          request.args.automation,
        );
        if (automationId === null)
          return {
            ok: false as const,
            reason: `"${validated.normalized}" is not a Collection in this workspace.`,
          };
        if (request.verb === "automationRuns") {
          const page = request.args.server
            ? await automations.serverRuns(automationId, request.args.page)
            : await automations.runs(automationId, request.args.page);
          if (page === null) return { ok: false as const, reason: SERVER_RUNS_UNREADABLE };
          const listed: CliResultByVerb["automationRuns"] = {
            ok: true,
            runs: page.runs.map(({ writes, ...run }) => ({
              ...automationRunFields(run),
              changes: writes.length,
            })),
            next: page.next,
          };
          return listed;
        }
        if (request.verb === "automationRun" && request.args.server) {
          const run = await automations.serverRun(automationId, request.args.run);
          if (run === null)
            return {
              ok: false as const,
              reason: `Your server has no run ${request.args.run} of this automation that this computer can read.`,
            };
          const { writes, ...fields } = run;
          const read: CliResultByVerb["automationRun"] = {
            ok: true,
            run: { ...automationRunFields(fields), server: true, changes: writes.map(cliChange) },
          };
          return read;
        }
        if (request.verb === "automationRun") {
          const run = await automations.run(automationId, request.args.run);
          if (run === null) {
            return {
              ok: false as const,
              reason: `This computer has no run ${request.args.run} of this automation. Each computer keeps the runs of the automations it ran.`,
            };
          }
          const read: CliResultByVerb["automationRun"] = {
            ok: true,
            run: {
              ...automationRunFields(run),
              ...(run.findMs === undefined ? {} : { findMs: run.findMs }),
              ...(run.planMs === undefined ? {} : { planMs: run.planMs }),
              ...(run.writeMs === undefined ? {} : { writeMs: run.writeMs }),
              ...(run.writeCount === undefined ? {} : { writeCount: run.writeCount }),
              steps: run.steps.map((step) => ({
                step: step.step,
                changes: step.writes.map(cliChange),
              })),
              failedStep: run.failedStep,
              startsOver: run.startsOver,
            },
          };
          return read;
        }
        return automationRetryResult(
          await automations.retry({
            automationId,
            claimId: request.args.run,
            startOver: request.args.startOver,
          }),
        );
      } catch (error) {
        return mcpFailure(
          error,
          `failed to reach the runs of ${request.args.automation} in ${validated.normalized}`,
        );
      }
    }

    case "fileWrite": {
      if (request.args.actor !== "agent")
        return {
          ok: false,
          written: [],
          reason: `A file write through the CLI socket is recorded as an agent's; send actor "agent".`,
        };
      if (context.canvasShareId) {
        const [file] = request.args.files;
        if (
          !context.saveReceivedFile ||
          !file ||
          request.args.files.length !== 1 ||
          file.createOnly ||
          !file.expectedSha256
        )
          return {
            ok: false,
            reason: "Read one existing text file and pass its current expectedSha256.",
          };
        return context.saveReceivedFile(file);
      }
      if (!context.writeFiles)
        return {
          ok: false,
          written: [],
          reason: "dohc could not start the engine for this workspace. Restart dohc to try again.",
        };
      try {
        const result = await context.writeFiles(
          request.args.files,
          editOrigin(context.writer, request.args.agent),
          request.args.requestId,
          context.inRoomRun ? { check: keepCanvasLayout } : undefined,
        );
        if (result.written?.length) await notifyWrite(options, context);
        return result;
      } catch (error) {
        return pathFreeFailure(error, "dohc could not write the files.");
      }
    }

    case "historyOperation":
    case "historyUndo": {
      // Every refused Undo carries a refusal, and main can name none of these.
      const refused = ({ reason }: { reason: string }) => ({
        ok: false as const,
        reason,
        ...(request.verb === "historyUndo" ? { refusal: { code: "unexplained" as const } } : {}),
      });
      if (request.verb === "historyUndo" && request.args.actor !== "agent")
        return refused({
          reason: `An Undo through the CLI socket is recorded as an agent's; send actor "agent".`,
        });
      if (!context.historyOperation || !context.historyUndo)
        return refused({ reason: "The workspace engine is not running." });
      try {
        if (request.verb === "historyOperation")
          return await context.historyOperation(request.args);
        const result = await context.historyUndo(
          request.args,
          editOrigin(context.writer, request.args.agent),
        );
        if (result.ok) await notifyWrite(options, context);
        return result;
      } catch (error) {
        return refused(
          pathFreeFailure(
            error,
            `dohc could not ${request.verb === "historyUndo" ? "undo" : "read"} this operation.`,
          ),
        );
      }
    }

    case "fileDuplicate": {
      if (context.readOnly)
        return {
          ok: false,
          reason: "Duplicate requires the owning workspace. Open it to continue.",
        };
      if (request.args.actor !== "agent")
        return { ok: false, reason: 'Duplicate through the CLI socket requires actor "agent".' };
      if (!context.duplicateFile)
        return { ok: false, reason: "Restart dohc before duplicating this file." };
      return await onceForRequestId(
        context,
        options,
        request.args.requestId,
        ["fileDuplicate", request.args.path, request.args.agent ?? null],
        async () => {
          const result = await context.duplicateFile!(
            request.args.path,
            editOrigin(context.writer, request.args.agent),
            request.args.requestId,
          ).catch((error) => pathFreeFailure(error, "dohc could not duplicate the file."));
          if (result.ok) await notifyWrite(options, context);
          return { done: result.ok, result };
        },
        completion,
      );
    }
    case "fileMove":
    case "fileDelete": {
      const change = request.verb === "fileMove" ? "move" : "delete";
      if (request.args.actor !== "agent")
        return {
          ok: false,
          reason: `A file ${change} through the CLI socket is recorded as an agent's; send actor "agent".`,
        };
      if (!context.movePath || !context.deletePath)
        return {
          ok: false,
          reason: "dohc could not start the engine for this workspace. Restart dohc to try again.",
        };
      try {
        const origin = editOrigin(context.writer, request.args.agent);
        if (context.inRoomRun) {
          const paths =
            request.verb === "fileMove"
              ? [request.args.fromPath, request.args.toPath]
              : [request.args.path];
          for (const path of paths) {
            const admitted = await admitPath(context.rootPath, path);
            keepCanvasLayout(admitted.path);
            keepCanvasLayout(admitted.physical);
          }
        }
        if (request.verb === "fileMove") {
          const result = await context.movePath(
            {
              fromPath: request.args.fromPath,
              toPath: request.args.toPath,
              ...(request.args.overwrite !== undefined
                ? { overwrite: request.args.overwrite }
                : {}),
              ...(request.args.confirmNotVersioned ? { confirmNotVersioned: true } : {}),
            },
            origin,
            request.args.requestId,
          );
          if (result.ok || result.deleted?.length || result.withoutHistory?.length)
            await notifyWrite(options, context);
          return result;
        }
        const result = await context.deletePath(
          request.args.path,
          origin,
          request.args.requestId,
          request.args.confirmNotVersioned,
        );
        if (result.ok || result.deleted?.length || result.withoutHistory?.length)
          await notifyWrite(options, context);
        return result;
      } catch (error) {
        return pathFreeFailure(error, `dohc could not ${change} the file.`);
      }
    }

    // Shared views inspect and press Buttons through the owner's host.
    case "automationButtons": {
      if (!context.buttons)
        return { ok: false as const, reason: "buttons are not available in this workspace" };
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.collectionPath);
      try {
        const buttons = await context.buttons.inspect(
          {
            collectionPath: validated.normalized,
            ...(request.args.table === undefined ? {} : { table: request.args.table }),
          },
          pressActor(context.writer),
        );
        return { ok: true as const, buttons };
      } catch (error) {
        return mcpFailure(error, "failed to inspect buttons");
      }
    }
    case "automationPress": {
      const buttons = context.buttons;
      if (!buttons)
        return { ok: false as const, reason: "buttons are not available in this workspace" };
      const validated = validateUserReadPath(request.args.collectionPath, {
        platform: process.platform,
      });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.collectionPath);
      if (isSharedWithMePath(validated.normalized)) {
        return {
          ok: false as const,
          reason: `"${validated.normalized}" is not a Collection in this workspace.`,
        };
      }
      const { field, record, table, confirm, requestId } = request.args;
      const collectionPath = validated.normalized;
      const pressWith = async (pressKey: string) => {
        try {
          return automationPressResult(
            await buttons.press(
              {
                collectionPath,
                field,
                recordId: record,
                ...(table === undefined ? {} : { table }),
                confirm,
                pressKey,
              },
              pressActor(context.writer),
            ),
          );
        } catch (error) {
          return mcpFailure(error, `failed to press ${field}`);
        }
      };
      if (requestId === undefined) return await pressWith(randomUUID());
      // Only a press is remembered, so a press refused for its questions can be sent again with confirm.
      return await onceForRequestId(
        context,
        options,
        requestId,
        [collectionPath, field, record, table ?? null, confirm],
        async () => {
          // The request id is the press's key, so a resend after a restart names the same press.
          const result = await pressWith(requestId);
          return { done: result.ok, result };
        },
        completion,
      );
    }

    case "fileList": {
      if (!context.receivedFiles || request.args.shareId !== context.canvasShareId)
        throw new CliCommandError("Reopen this shared canvas.");
      const { paths } = await context.receivedFiles();
      return { paths };
    }
    case "documentRead":
      if (
        context.canvasShareId &&
        !(await context.receivedFiles?.())?.paths.includes(request.args.path)
      )
        throw new CliCommandError("Check your access to this shared page.");
      if (isSecretPath(request.args.path))
        return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
      try {
        return await readDocument(context.documents, request.args.path, process.platform);
      } catch (error) {
        return mcpFailure(error, `failed to read document: ${request.args.path}`);
      }

    case "documentHeld":
      // A share mount's notes are held in their original workspace, not this one.
      if (!context.heldChange || context.readOnly || isSharedWithMePath(request.args.path))
        return heldChangesUnavailable();
      try {
        return { ok: true as const, change: await context.heldChange(request.args.path) };
      } catch (error) {
        return mcpFailure(error, `dohc could not read the held change for ${request.args.path}.`);
      }

    case "versionList":
    case "versionCompare":
    case "versionConflicts":
    case "versionCreate":
    case "versionSwitch":
    case "versionMerge":
    case "versionUpdate":
    case "versionArchive":
    case "versionResolve": {
      const versions = context.versions;
      if (!versions) return versionsUnavailable();
      // A version as version list names it: by its name, then by its ID.
      const named = async (name: string) => {
        const { versions: all, activeVersionId } = await versions.list(true);
        const version =
          all.find((candidate) => candidate.name === name) ??
          all.find((candidate) => candidate.id === name);
        return { version, active: all.find((candidate) => candidate.id === activeVersionId) };
      };
      const unknown = (name: string) => ({
        ok: false as const,
        reason: `No version is called ${name}. Run dohc version list to see them.`,
      });
      try {
        switch (request.verb) {
          case "versionList":
            return { ok: true as const, ...(await versions.list(request.args.includeArchived)) };
          case "versionConflicts": {
            const page = await versions.conflicts(request.args.afterConflictId);
            return "status" in page
              ? historyPolicyUnreadable(page, "Conflicts are hidden")
              : { ok: true as const, ...page };
          }
          case "versionCompare": {
            const { version } = await named(request.args.version);
            if (!version) return unknown(request.args.version);
            if (version.kind === "main")
              return {
                ok: false as const,
                reason: "Versions compare with Main. Name another version.",
              };
            const page = await versions.compare(version.id, request.args.afterPath);
            if ("status" in page) return historyPolicyUnreadable(page, "Version files are hidden");
            return { ok: true as const, version: { id: version.id, name: version.name }, ...page };
          }
          case "versionCreate": {
            const name = request.args.name;
            try {
              return { ok: true as const, version: await versions.create(name) };
            } catch (error) {
              // The menu's name field says the same.
              const refusal = versionNameRefusal(error);
              if (refusal === "taken")
                return {
                  ok: false as const,
                  reason: `Another version is called ${name}. Choose another name.`,
                };
              if (refusal === "invalid")
                return {
                  ok: false as const,
                  reason: "dohc can't use that name. Choose another name.",
                };
              if (error instanceof VersionFilesError) {
                const { active } = await named(name);
                const reason = versionFilesWords(
                  error.outcome,
                  error.versionMade ? "created" : "create",
                  name,
                  error.outcome.kind === "blocked" && active ? active.name : null,
                );
                return { ok: false as const, reason };
              }
              return pathFreeFailure(error, `dohc could not create the version ${name}.`);
            }
          }
          case "versionSwitch": {
            const { version, active } = await named(request.args.version);
            if (!version) return unknown(request.args.version);
            try {
              // Also for the active version: its last switch may have left
              // files unwritten.
              const { changedFileCount } = await versions.switch(version.id);
              return {
                ok: true as const,
                version: { id: version.id, name: version.name },
                changedFileCount,
              };
            } catch (error) {
              if (!(error instanceof VersionFilesError)) throw error;
              const reason = versionFilesWords(
                error.outcome,
                "switch",
                version.name,
                active && active.id !== version.id ? active.name : null,
              );
              return { ok: false as const, reason };
            }
          }
          case "versionMerge":
          case "versionUpdate": {
            const update = request.verb === "versionUpdate";
            const { version } = await named(request.args.version);
            if (!version) return unknown(request.args.version);
            if (!update && version.kind === "main")
              return {
                ok: false as const,
                reason: "Versions merge into Main. Name another version.",
              };
            if (!version.canMergeIntoMain)
              return {
                ok: false as const,
                reason: update
                  ? "Only versions made from Main can update from Main."
                  : "Only versions made from Main can merge into Main.",
              };
            const summary = update
              ? await versions.update(version.id)
              : await versions.merge(version.id);
            const page = await versions.conflicts(
              undefined,
              update
                ? { sourceVersionId: "main", targetVersionId: version.id }
                : { sourceVersionId: version.id, targetVersionId: "main" },
            );
            if ("status" in page)
              return historyPolicyUnreadable(
                page,
                `The ${update ? "update" : "merge"} ran, and its conflicts are hidden`,
              );
            return {
              ok: true as const,
              version: { id: version.id, name: version.name },
              ...summary,
              ...page,
            };
          }
          case "versionArchive": {
            const { version } = await named(request.args.version);
            if (!version) return unknown(request.args.version);
            await versions.archive(version.id, !request.args.restore);
            return {
              ok: true as const,
              version: { id: version.id, name: version.name },
              archived: !request.args.restore,
            };
          }
          case "versionResolve": {
            const { conflictId, resolution } = request.args;
            // Only a conflict version conflicts shows can be resolved, so a
            // hidden file's conflict reads as no conflict at all.
            let conflict: CliVersionPage<"versionConflicts">["conflicts"][number] | undefined;
            let after: string | undefined;
            do {
              const page = await versions.conflicts(after);
              if ("status" in page) return historyPolicyUnreadable(page, "Conflicts are hidden");
              conflict = page.conflicts.find((candidate) => candidate.conflictId === conflictId);
              after = page.nextAfterConflictId ?? undefined;
            } while (!conflict && after !== undefined);
            if (!conflict)
              return {
                ok: false as const,
                reason: `No open conflict has the ID ${conflictId}. Run dohc version conflicts to see them.`,
              };
            if (resolution.keep === "combined" && conflict.contentKind === "binary") {
              return {
                ok: false as const,
                reason:
                  "This conflict is between binary files, so it takes no combined text. Keep current or incoming.",
              };
            }
            await versions.resolve(conflictId, resolution);
            const remaining = await versions.conflicts();
            return "status" in remaining
              ? historyPolicyUnreadable(remaining, "Conflicts are hidden")
              : { ok: true as const, ...remaining };
          }
        }
      } catch (error) {
        return pathFreeFailure(
          error,
          request.verb === "versionList" ||
            request.verb === "versionCompare" ||
            request.verb === "versionConflicts"
            ? "dohc could not read the workspace's versions."
            : "dohc could not change the workspace's versions.",
        );
      }
    }

    case "keptCopies": {
      const keptCopies = context.keptCopies;
      if (!keptCopies) return keptCopiesUnavailable();
      try {
        return { ok: true as const, ...(await keptCopies.list()) };
      } catch (error) {
        return mcpFailure(error, "failed to list kept copies");
      }
    }

    case "keepOutsideChange": {
      const keptCopies = context.keptCopies;
      if (!keptCopies) return keptCopiesUnavailable();
      try {
        const kept = await keptCopies.keepOutsideChange(request.args.path);
        if (kept) await notifyWrite(options, context);
        return { ok: true as const, path: request.args.path, kept };
      } catch (error) {
        return pathFreeFailure(
          error,
          `dohc could not keep the outside change to ${request.args.path}.`,
        );
      }
    }

    case "saveKeptCopy": {
      const keptCopies = context.keptCopies;
      if (!keptCopies) return keptCopiesUnavailable();
      try {
        const saved = await keptCopies.save(request.args.id);
        if (saved.status === "saved") await notifyWrite(options, context);
        return { ok: true as const, ...saved };
      } catch (error) {
        return mcpFailure(error, `failed to save kept copy ${request.args.id}`);
      }
    }

    case "discardProtectedCopy": {
      const keptCopies = context.keptCopies;
      if (!keptCopies) return keptCopiesUnavailable();
      try {
        return { ok: true as const, ...(await keptCopies.discardProtected(request.args.id)) };
      } catch (error) {
        return pathFreeFailure(error, "dohc could not discard the kept change.");
      }
    }

    case "retainedCopies": {
      const retainedCopies = context.retainedCopies;
      if (!retainedCopies) return retainedCopiesUnavailable();
      try {
        return { ok: true as const, ...(await retainedCopies.list()) };
      } catch (error) {
        return mcpFailure(error, "failed to list old file copies");
      }
    }

    case "deleteRetainedCopies": {
      const retainedCopies = context.retainedCopies;
      if (!retainedCopies || context.readOnly) return retainedCopiesUnavailable();
      try {
        return { ok: true as const, ...(await retainedCopies.delete(request.args.copies)) };
      } catch (error) {
        return mcpFailure(error, "failed to delete old file copies");
      }
    }

    case "liveKeptEdits": {
      const keptEdits = context.keptEdits;
      if (!keptEdits || context.readOnly) return keptEditsUnavailable();
      try {
        const [kept, pendingShare, pendingShareWhileOpen] = await Promise.all([
          keptEdits.list(),
          keptEdits.pendingShare(),
          keptEdits.pendingShareWhileOpen(),
        ]);
        return {
          ok: true as const,
          keptEdits: kept,
          pendingShare: [...pendingShare],
          pendingShareWhileOpen: [...pendingShareWhileOpen],
        };
      } catch (error) {
        return mcpFailure(error, "failed to list kept edits");
      }
    }

    case "saveRecoveryCopy": {
      const keptEdits = context.keptEdits;
      if (!keptEdits || context.readOnly) return keptEditsUnavailable();
      try {
        const saved = await keptEdits.saveRecoveryCopy(request.args.path, request.args.incident);
        await notifyWrite(options, context);
        return {
          ok: true as const,
          copyPath: saved.copyPath,
          packagePath: saved.packagePath,
          notInNote: saved.notInNote,
          folder: posix.dirname(saved.copyPath ?? saved.packagePath),
          storedOn: saved.storedOn,
          keptEdits: saved.keptEdits,
        };
      } catch (error) {
        return pathFreeFailure(
          error,
          `dohc could not save a recovery copy of ${request.args.path}.`,
        );
      }
    }

    case "retryKeptEdits": {
      const keptEdits = context.keptEdits;
      if (!keptEdits || context.readOnly) return keptEditsUnavailable();
      try {
        await keptEdits.retry(request.args.path, request.args.incident);
        return { ok: true as const, path: request.args.path };
      } catch (error) {
        return mcpFailure(error, `failed to try again for ${request.args.path}`);
      }
    }

    case "stopAgain": {
      const keptEdits = context.keptEdits;
      if (!keptEdits || context.readOnly) return keptEditsUnavailable();
      try {
        const stopped = await keptEdits.stopAgain(request.args.path, request.args.incident);
        await notifyWrite(options, context);
        return { ok: true as const, path: request.args.path, keptEdits: stopped.keptEdits };
      } catch (error) {
        return mcpFailure(error, `failed to stop live editing again for ${request.args.path}`);
      }
    }

    case "heldNoteChange": {
      if (!context.heldNoteChange || context.readOnly || request.args.actor !== "agent") {
        return {
          ok: false as const,
          reason: "Only a local agent in the owner's workspace can drop or restore a held change.",
        };
      }
      const path = validateUserWritePath(request.args.path);
      if (!path.ok) return cliPathRejected(path.reason, request.args.path);
      const { agent } = context.writer;
      try {
        const input =
          request.args.action === "review"
            ? { path: path.normalized, action: "review" as const }
            : {
                path: path.normalized,
                action: request.args.action,
                token: request.args.token,
                author: {
                  kind: "agent" as const,
                  agentId: agent.id,
                  onBehalfOf: agent.onBehalfOf,
                  ...(agent.runId === null ? {} : { agentRunId: agent.runId }),
                  ...(agent.depth > 0 ? { depth: agent.depth } : {}),
                },
              };
        const result = await context.heldNoteChange(input);
        if (input.action !== "review") await notifyWrite(options, context);
        return { ok: true as const, ...result };
      } catch (error) {
        return mcpFailure(error, "dohc could not change the held note.");
      }
    }
    case "liveDocuments": {
      const live = context.liveDocuments;
      if (!live || context.readOnly) return liveDocumentsUnavailable();
      try {
        return { ok: true as const, ...(await live.list(request.args.cursor)) };
      } catch (error) {
        return mcpFailure(error, "failed to list live documents");
      }
    }

    case "liveStop": {
      const live = context.liveDocuments;
      if (!live || context.readOnly) return liveDocumentsUnavailable();
      try {
        const stopped = await live.stop(
          request.args.path,
          liveAuthor(context.writer),
          request.args.objectId,
        );
        await notifyWrite(options, context);
        return {
          ok: true as const,
          path: request.args.path,
          keptEdits: stopped.keptEdits,
          ...(stopped.already ? { already: true as const } : {}),
        };
      } catch (error) {
        return mcpFailure(error, `failed to stop live editing for ${request.args.path}`);
      }
    }

    case "documentEdit": {
      if (context.canvasShareId) {
        const scope = await context.receivedFiles?.();
        if (scope?.access !== "edit" || !scope.paths.includes(request.args.path))
          throw new CliCommandError("Check your Edit access to this shared page.");
      }
      const documents = context.documents;
      if (!documents) return documentsUnavailable();
      const { actor, agent, find, replacement } = request.args;
      if (actor !== "agent") return { ok: false as const, reason: EDIT_AS_AGENT_REFUSAL };
      const resolvedPath = request.args.path;
      const validated = validateUserWritePath(resolvedPath);
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.path);
      const path = validated.normalized;
      if (isSecretPath(path)) return { ok: false as const, reason: SECRET_READ_DENIED_REASON };
      const edit = async (): Promise<{ done: boolean; result: unknown }> => {
        try {
          const outcome = await documents.edit({
            ...(request.args.allowLossySourceSha256
              ? { allowLossySourceSha256: request.args.allowLossySourceSha256 }
              : {}),
            path,
            edit: { find, replacement },
            origin: editOrigin(context.writer, request.args.agent),
          });
          return { done: true, result: { ok: true as const, ...outcome } };
        } catch (error) {
          return {
            // An edit that reached the document is remembered with its
            // failure, so a retry does not apply it again.
            done: error instanceof LiveDocumentEditAppliedError,
            result: mcpFailure(error, `failed to edit document: ${request.args.path}`),
          };
        }
      };
      const requestId = request.args.requestId;
      if (requestId === undefined) return (await edit()).result;
      return await onceForRequestId(
        context,
        options,
        requestId,
        [
          path,
          find ?? null,
          replacement,
          agent ?? null,
          request.args.allowLossySourceSha256 ?? null,
        ],
        edit,
        completion,
      );
    }

    case "documentCreate": {
      const documents = context.documents;
      if (!documents) return documentsUnavailable();
      const { actor, markdown } = request.args;
      if (actor !== "agent") return { ok: false as const, reason: CREATE_AS_AGENT_REFUSAL };
      // A new file, so the stricter materialization rules apply.
      const path = request.args.path;
      const validated = validateUserMaterializePath(path, { platform: process.platform });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.path);
      if (liveDocumentKindForPath(validated.normalized) !== "richdoc") {
        return {
          ok: false as const,
          reason: `a document path ends in .md or .markdown: ${request.args.path}`,
        };
      }
      try {
        return {
          ok: true as const,
          ...(await documents.create({
            path: validated.normalized,
            markdown,
            origin: editOrigin(context.writer, request.args.agent),
          })),
        };
      } catch (error) {
        return mcpFailure(error, `failed to create document: ${request.args.path}`);
      }
    }

    // A comment on a file takes the path a person's does: a chat linked to
    // the file, then its first message, through the one chat write module.
    case "fileChatStart": {
      if (request.args.actor !== "agent") {
        return {
          ok: false as const,
          reason: 'a comment through the CLI socket is recorded as an agent\'s; send actor "agent"',
        };
      }
      const validated = validateUserReadPath(request.args.path, { platform: process.platform });
      if (!validated.ok) return cliPathRejected(validated.reason, request.args.path);
      const input = {
        path: validated.normalized,
        title: request.args.title,
        body: request.args.body,
        ...(request.args.runId ? { runId: request.args.runId } : {}),
        ...(request.args.agent ? { agent: request.args.agent } : {}),
        ...(request.args.reported ? { reported: request.args.reported } : {}),
      };
      const requestId = request.args.requestId;
      if (requestId === undefined) return (await startFileChat(context, input, options)).result;
      return await onceForRequestId(
        context,
        options,
        requestId,
        [
          input.path,
          input.title,
          input.body,
          input.runId ?? null,
          input.agent ?? null,
          input.reported ?? null,
        ],
        async () => {
          const started = await startFileChat(context, input, options);
          return { done: started.created, result: started.result };
        },
        completion,
      );
    }

    case "groups":
      return listGroups(chats);

    case "threads": {
      const rooms = context.agentRooms;
      return listGroupThreads(chats, {
        group: request.args.group,
        reader:
          context.writer.actor === "agent"
            ? chatAgentReader(context, context.run?.runId ?? null)
            : null,
        // A Room shared while the list was read leaves its threads read.
        ...(rooms && { stillUnread: (threadId, at) => rooms.openAt(threadId, at) }),
      });
    }

    case "show": {
      const shown = await showChat(chats, request.args);
      if ("stream" in shown) return shown;
      if (!request.args.peek) {
        if (context.readOnly && !context.joined) {
          throw new CliCommandError("show requires --peek in a read-only workspace");
        }
        // A read from a run dohc started is its agent's, whatever actor it
        // names, so it never moves your read place.
        await markShownThreadRead(
          context,
          context.writer.actor,
          chatAgentReader(context, context.run?.runId ?? null),
          shown.read,
        );
        await notifyWrite(options, context);
      }
      return shown.thread;
    }

    default:
      break;
  }

  const channels = request.verb === "reply" ? [] : await loadChannels(chats);
  const nowMs = options.nowMs ?? Date.now;

  switch (request.verb) {
    case "groupCreate": {
      if (!context.createGroup)
        throw new CliCommandError("Groups cannot be created in this workspace.");
      const channel = await context.createGroup({
        name: request.args.name,
        ...(request.args.purpose !== undefined ? { purpose: request.args.purpose } : {}),
        ...(request.args.type ? { type: request.args.type } : {}),
        ...(request.args.level ? { level: request.args.level } : {}),
      });
      await notifyWrite(options, context);
      return { group: groupForCli(channel) };
    }

    case "inbox": {
      if (context.writer.actor === "human") {
        const groups = await Promise.all(
          channels.map(async (channel) => ({
            channel,
            summaries: await listChannelThreads(chats, channel.engine),
          })),
        );
        const channelThreads = groups.flatMap(({ channel, summaries }) =>
          summaries
            .filter((summary) => summary.unreadCount > 0)
            .map((summary) => ({
              id: cliThreadId(summary.thread.id),
              title: summary.thread.title,
              commentCount: Math.max(0, summary.messageCount - 1),
              openDecisionCount: summary.openDecisionCount,
              unread: true as const,
              updatedAtMs: summary.thread.updatedAtMs,
              group: channel.cli,
            })),
        );
        const unreadFileIds = await humanUnreadFileThreadIds(context);
        const fileThreads = (await loadThreads(chats, channels)).filter(
          (thread) => thread.thread.linkedFile && unreadFileIds.has(thread.thread.id),
        );
        const messagesByThread = await loadMessagesByThread(chats, fileThreads);
        const unreadFileThreads = await Promise.all(
          fileThreads.map(async (thread) => ({
            id: cliThreadId(thread.thread.id),
            title: thread.thread.title,
            ...(await threadCounts(chats, thread, messagesByThread.get(thread.thread.id) ?? [])),
            unread: true,
            updatedAtMs: thread.thread.updatedAtMs,
            group: thread.group,
          })),
        );
        const threads = [...channelThreads, ...unreadFileThreads];
        threads.sort(
          (left, right) => right.updatedAtMs - left.updatedAtMs || right.id.localeCompare(left.id),
        );
        return { threads, mentions: [] };
      }

      const loadedThreads = await loadThreads(chats, channels);
      const loadedById = new Map(loadedThreads.map((thread) => [thread.thread.id, thread]));
      // An agent you run, and the agent of a run dohc dispatched, each read
      // their own unread work: their chat, and each message elsewhere that
      // asked them. Connected agents share plain @agent mentions and replies
      // in threads they posted in. Agent chats belong to their agents.
      const reader = chatAgentReader(context, context.run?.runId ?? null);
      const readerAgentId =
        reader.kind === "connected"
          ? reader.agentId
          : reader.kind === "run"
            ? (context.run?.agentId ?? null)
            : null;
      const mentionRows = await context.store.listAgentUnreadRequests(context.workspaceId, reader);
      const unread =
        reader.kind === "unnamed"
          ? [...new Set(mentionRows.map((row) => row.threadId))].map((id) => ({ id }))
          : await context.store.listAgentUnreadThreads(context.workspaceId, reader);
      const agentChannelIds = new Set(
        channels
          .filter(
            ({ engine }) =>
              engine.kind === "agent" &&
              (readerAgentId === null || engine.agentId === readerAgentId),
          )
          .map(({ engine }) => engine.id),
      );
      const inboxThreads = await Promise.all(
        unread
          .map((thread) => loadedById.get(thread.id))
          .filter((thread): thread is LoadedThread =>
            Boolean(thread?.thread.channelId && agentChannelIds.has(thread.thread.channelId)),
          )
          .map(async (thread) => {
            const messages = await context.store.listMessages({
              workspaceId: context.workspaceId,
              threadId: thread.thread.id,
            });
            const counts = await threadCounts(chats, thread, messages);
            return {
              id: cliThreadId(thread.thread.id),
              title: thread.thread.title,
              ...counts,
              unread: true,
              updatedAtMs: thread.thread.updatedAtMs,
              group: thread.group,
            };
          }),
      );
      inboxThreads.sort((left, right) => right.updatedAtMs - left.updatedAtMs);

      const messageCache = new Map<string, ChatMessage[]>();
      const mentions: CliResultByVerb["inbox"]["mentions"] = [];
      for (const mention of mentionRows) {
        const thread = loadedById.get(mention.threadId);
        if (!thread) continue;
        // Requests in an agent chat are already in the threads above.
        if (thread.thread.channelId && agentChannelIds.has(thread.thread.channelId)) continue;
        let messages = messageCache.get(thread.thread.id);
        if (!messages) {
          messages = await context.store.listMessages({
            workspaceId: context.workspaceId,
            threadId: thread.thread.id,
          });
          messageCache.set(thread.thread.id, messages);
        }
        const message = messages.find((candidate) => candidate.id === mention.messageId);
        if (!message) continue;
        mentions.push({
          threadId: cliThreadId(thread.thread.id),
          messageId: cliMessageId(message.id),
          group: thread.group,
          author: authorForCli(message),
          createdAtMs: message.createdAtMs,
          text: normalizeMatchedText(message.body),
        });
      }
      mentions.sort((left, right) => right.createdAtMs - left.createdAtMs);
      // Sharing is read again as the answer goes, since it may have started
      // meanwhile. The threads above are agent chats, in no Room.
      const rooms = context.agentRooms;
      if (!rooms) return { threads: inboxThreads, mentions };
      const engineIds = new Map(
        loadedThreads.map((thread) => [cliThreadId(thread.thread.id), thread.thread.id]),
      );
      const open = (threadId: string, at: number) => {
        const engineId = engineIds.get(threadId);
        return engineId !== undefined && rooms.openAt(engineId, at);
      };
      return {
        threads: inboxThreads,
        mentions: mentions.filter((mention) => open(mention.threadId, mention.createdAtMs)),
      };
    }

    case "post": {
      const channel = resolveChannel(request.args.group, channels);
      if (channel.engine.kind === "dm") {
        throw new CliCommandError("DMs are streams. Use 'dohc chat reply <thread>'.");
      }
      // An agent DM is one conversation; the engine puts the message there.
      if (channel.engine.kind === "agent" && request.args.title) {
        throw new CliCommandError(
          "An agent DM is one conversation, so its messages have no title. Drop --title.",
        );
      }
      const { actor } = context.writer;
      refusePersonWork(actor, request.args.work);
      const host = options.chatWrites.host(context, {
        writer: chatWriter(context.writer, request.args.agent, request.args.reported),
        ...(request.args.work ? { work: request.args.work } : {}),
        resolveAttachments: () =>
          resolveAttachments(context, request.args.cwd, request.args.attachments),
      });
      const message = {
        channelId: channel.engine.id,
        ...(request.args.title ? { title: request.args.title } : {}),
        body: request.args.body,
        needsDecision: request.args.needsDecision,
        ...(request.args.options ? { options: request.args.options } : {}),
        ...(request.args.optionDetails ? { optionDetails: request.args.optionDetails } : {}),
      };
      // A chat-only group shows only its chat lane, so a post there joins it.
      const started =
        channel.engine.type === "chat"
          ? await sendToStream(host, message)
          : await postToGroup(host, message);
      const linkWarning = await linkRunMessage(
        context,
        {
          actor,
          ...(request.args.runId ? { runId: request.args.runId } : {}),
          messageId: started.message.id,
        },
        options,
      );
      await notifyWrite(options, context, "chat");
      return {
        group: channel.cli,
        threadId: cliThreadId(started.threadId),
        messageId: cliMessageId(started.message.id),
        title: started.thread.title,
        ...(linkWarning ? { warning: linkWarning } : {}),
      };
    }

    case "nothingToReport": {
      const { threadId } = await readReplyThread(context, chats, request.args.thread);
      // Only a run dohc started, proven by its secret, says this of itself.
      const runId = context.connected ? null : (request.args.runId ?? context.run?.runId ?? null);
      if (!options.chatRuns || runId === null)
        throw new CliCommandError(QUIET_RUN_REFUSALS["not-running"]);
      const refusal = options.chatRuns.endRunQuietly(context.workspaceId, runId, threadId);
      if (refusal) throw new CliCommandError(QUIET_RUN_REFUSALS[refusal]);
      return { threadId: cliThreadId(threadId), nothingToReport: true as const };
    }

    case "reply": {
      const { actor } = context.writer;
      const selfTestReplyId =
        actor === "agent"
          ? (options.chatRuns?.selfTestReply(context.workspaceId, {
              threadId: request.args.thread,
              body: request.args.body,
              runAgentId:
                context.connected === undefined && context.run?.runId === null
                  ? context.run.agentId
                  : null,
            }) ?? null)
          : null;
      if (selfTestReplyId !== null)
        return { threadId: request.args.thread, messageId: selfTestReplyId };
      const { threadId, messages } = await readReplyThread(context, chats, request.args.thread);
      // dohc binds the run's thread when it starts the run, in its home.
      if (context.chainedRun && (!context.run || threadId !== context.callerRun?.threadId))
        throw new CliCommandError("An automation's agent replies only in the thread that woke it.");
      const parent = request.args.to
        ? resolveMessageInThread(request.args.to, messages)
        : actor === "agent"
          ? // An agent you run answers no run.
            await askingThreadParent(
              context,
              threadId,
              messages,
              context.connected ? null : (request.args.runId ?? context.run?.runId ?? null),
              options.onError,
            )
          : undefined;
      let decisionMessage: ChatMessage | undefined;
      let question: ChatDecision | undefined;
      if (request.args.resolve) {
        decisionMessage = resolveMessageInThread(request.args.resolve, messages);
        const decisions = await context.store.listThreadDecisions(context.workspaceId, threadId);
        const decision = decisions.find((candidate) => candidate.messageId === decisionMessage?.id);
        if (!decision || decision.state !== "open") {
          throw new CliCommandError(
            `message is not an open decision: ${cliMessageId(decisionMessage.id)}`,
          );
        }
        question = decision;
      }
      refusePersonWork(actor, request.args.work);
      const host = options.chatWrites.host(context, {
        writer: chatWriter(context.writer, request.args.agent, request.args.reported),
        ...(request.args.work ? { work: request.args.work } : {}),
        resolveAttachments: () =>
          resolveAttachments(context, request.args.cwd, request.args.attachments),
      });
      const reply = {
        threadId,
        ...(parent ? { parentMessageId: parent.id } : {}),
        body: request.args.body,
        needsDecision: request.args.needsDecision,
        ...(request.args.options ? { options: request.args.options } : {}),
        ...(request.args.optionDetails ? { optionDetails: request.args.optionDetails } : {}),
      };
      // The poll's choice is checked before the reply, so a wrong one posts nothing.
      const answered = decisionMessage
        ? await answerDecision(host, {
            ...reply,
            question,
            resolves: {
              messageId: decisionMessage.id,
              ...(request.args.choose ? { chosenOption: request.args.choose } : {}),
            },
          })
        : undefined;
      const message = answered ? answered.message : await replyInThread(host, reply);
      const linkWarning = await linkRunMessage(
        context,
        {
          actor,
          ...(request.args.runId ? { runId: request.args.runId } : {}),
          messageId: message.id,
        },
        options,
      );
      const resolvedByReply = answered?.state === "resolved";
      let resolutionFailure: string | null = null;
      if (answered?.state === "failed") {
        resolutionFailure = oneLine(
          answered.failure instanceof Error ? answered.failure.message : "decision update failed",
        );
        options.onError?.(answered.failure);
      }
      if (actor === "agent") {
        try {
          await context.store.markThreadReadByAgent({
            workspaceId: context.workspaceId,
            reader: chatAgentReader(context, context.run?.runId ?? null),
            threadId,
            upTo: { createdAtMs: message.createdAtMs, messageId: message.id },
          });
        } catch (error) {
          options.onError?.(error);
        }
      }
      // chatWrites reports a decision's answer as broad activity already.
      await notifyWrite(options, context, decisionMessage ? "any" : "chat");
      if (actor === "agent" && options.agentCommented && !context.run?.runId) {
        const linked = await context.store
          .getThread({ workspaceId: context.workspaceId, threadId })
          .then(
            ({ thread }) => thread.linkedFile,
            (error: unknown) => {
              options.onError?.(error);
              return undefined;
            },
          );
        if (linked) {
          // The file's name now, if it moved since the comment started.
          const path = await context
            .filePathForObjectId(linked.objectId)
            .catch((error: unknown) => {
              options.onError?.(error);
              return null;
            });
          await noticeAgentComment(context, options, {
            threadId,
            message,
            started: false,
            path: path ?? linked.pathHint ?? null,
          });
        }
      }
      if (
        context.run?.runId &&
        options.chatRuns?.takeCanvasTitle(context.workspaceId, context.run.runId, threadId) &&
        request.args.canvasTitle
      ) {
        // The reply has already posted. A title is optional, even if the layout changed.
        await nameRoomCanvas(context, options, request.args.canvasTitle).catch((error: unknown) =>
          options.onError?.(error),
        );
      }
      const resolutionWarning =
        decisionMessage && !resolvedByReply
          ? `reply ${cliMessageId(message.id)} was posted, but decision ${cliMessageId(decisionMessage.id)} ` +
            (resolutionFailure
              ? `could not be resolved: ${resolutionFailure}`
              : "was already resolved by another message")
          : undefined;
      const warning = [linkWarning, resolutionWarning].filter(Boolean).join(" ");
      return {
        threadId: cliThreadId(threadId),
        messageId: cliMessageId(message.id),
        ...(parent ? { parentMessageId: cliMessageId(parent.id) } : {}),
        ...(decisionMessage && resolvedByReply
          ? { resolvedMessageId: cliMessageId(decisionMessage.id) }
          : {}),
        ...(warning ? { warning } : {}),
      };
    }

    case "react": {
      const target = await findThreadOrMessage(chats, channels, request.args.message);
      if (!target.rootMessage) {
        throw new CliCommandError(`no such message: ${request.args.message}`);
      }
      // Without a state each invocation toggles, resolved to added or removed
      // within its one admitted write.
      const reaction = await options.chatWrites.setReaction(context, {
        writer: chatWriter(context.writer, request.args.agent),
        threadId: target.thread.thread.id,
        messageId: target.rootMessage.id,
        emoji: request.args.emoji,
        state: request.args.state ?? "toggle",
      });
      await notifyWrite(options, context, "chat");
      return {
        threadId: cliThreadId(target.thread.thread.id),
        messageId: cliMessageId(target.rootMessage.id),
        emoji: request.args.emoji,
        state: reaction.state,
      };
    }

    case "chatDelete": {
      // A delete goes to the relay, as the Members page's actions do. A
      // workspace that never synced, or another share view, has none.
      if ((context.readOnly && !context.joined) || !context.members)
        throw new CliCommandError("Delete messages in a workspace that syncs, or one you joined.");
      const target = await findThreadOrMessage(chats, channels, request.args.message);
      if (!target.rootMessage) {
        throw new CliCommandError(`no such message: ${request.args.message}`);
      }
      const { beforeSend } = await agentDelete(options, context, target.rootMessage.id);
      try {
        await context.members(
          {
            action: "deleteMessage",
            threadId: target.thread.thread.id,
            messageId: target.rootMessage.id,
          },
          { beforeSend },
        );
      } catch (cause) {
        throw new CliCommandError(
          `${MESSAGE_DELETE_FAILED} ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      return {
        threadId: cliThreadId(target.thread.thread.id),
        messageId: cliMessageId(target.rootMessage.id),
        deleted: true as const,
      };
    }

    case "grep": {
      const threads = await loadThreads(chats, channels);
      const scopedChannel = request.args.group
        ? resolveChannel(request.args.group, channels).cli
        : null;
      const scopedThread = request.args.thread ? resolveThread(request.args.thread, threads) : null;
      const selected = threads.filter(
        (thread) =>
          (!scopedChannel || thread.group.id === scopedChannel.id) &&
          (!scopedThread || thread.thread.id === scopedThread.thread.id),
      );
      // Substring grep asks FTS for candidate thread/message ids before any
      // bodies are loaded. A candidate thread is then loaded in full so
      // context lines remain exact; regex and FTS fallbacks retain the
      // deadline-bounded full scan.
      const fts = request.args.regex
        ? null
        : await queryFtsCandidates(context, request.args.pattern, options.onDebug);
      const scanThreads =
        !request.args.regex && fts
          ? selected.filter((thread) => fts.threadIds.has(thread.thread.id))
          : selected;
      const messagesByThread = await loadMessagesByThread(chats, scanThreads);
      let matchesText: (text: string) => boolean;
      if (request.args.regex) {
        const searchableTexts = [
          ...new Set(
            scanThreads.flatMap((thread) => [
              thread.thread.title,
              ...(messagesByThread.get(thread.thread.id) ?? []).map((message) => message.body),
            ]),
          ),
        ];
        const regexMatches = await regexMatchesForTexts(
          {
            pattern: request.args.pattern,
            ignoreCase: request.args.ignoreCase,
            texts: searchableTexts,
          },
          options.regexScanTimeoutMs ?? REGEX_SCAN_TIMEOUT_MS,
        );
        const matchedByText = new Map(
          searchableTexts.map((text, index) => [text, regexMatches[index] ?? false]),
        );
        matchesText = (text) => matchedByText.get(text) ?? false;
      } else {
        matchesText = substringTextMatcher(request.args);
      }
      const threshold = sinceThreshold(request.args.since, nowMs());
      const matches: CliGrepMatch[] = [];
      for (const thread of scanThreads) {
        const messages = messagesByThread.get(thread.thread.id) ?? [];
        for (let index = 0; index < messages.length; index += 1) {
          const message = messages[index]!;
          const bodyCandidate = !fts || fts.messageIds.has(message.id);
          const titleCandidate = index === 0 && (!fts || fts.threadIds.has(thread.thread.id));
          const bodyInScope =
            (threshold === null || message.createdAtMs >= threshold) &&
            messageMatchesFrom(message, request.args.from);
          const bodyMatches = bodyInScope && bodyCandidate && matchesText(message.body);
          const titleMatches = titleCandidate && matchesText(thread.thread.title);
          if (!bodyMatches && !titleMatches) continue;
          const start = Math.max(0, index - request.args.context);
          const end = Math.min(messages.length, index + request.args.context + 1);
          matches.push({
            group: thread.group,
            threadId: cliThreadId(thread.thread.id),
            messageId: cliMessageId(message.id),
            author: authorForCli(message),
            createdAtMs: message.createdAtMs,
            text: normalizeMatchedText(bodyMatches ? message.body : thread.thread.title),
            contextBefore: messages.slice(start, index).map(grepContextMessage),
            contextAfter: messages.slice(index + 1, end).map(grepContextMessage),
          });
        }
      }
      matches.sort(
        (left, right) =>
          right.createdAtMs - left.createdAtMs || left.messageId.localeCompare(right.messageId),
      );
      if (request.args.filesWithMatches) {
        return {
          threadIds: [...new Set(matches.map((match) => match.threadId))].slice(
            0,
            request.args.limit,
          ),
        };
      }
      return { matches: matches.slice(0, request.args.limit) };
    }

    case "export": {
      const threads = await loadThreads(chats, channels);
      let selected: LoadedThread[];
      if (request.args.scope.kind === "thread") {
        selected = [resolveThread(request.args.scope.thread, threads)];
      } else if (request.args.scope.kind === "group") {
        const channel = resolveChannel(request.args.scope.group, channels);
        selected = threads.filter((thread) => thread.group.id === channel.cli.id);
      } else {
        selected = threads;
      }
      if (context.readOnly) {
        throw new CliCommandError("cannot export from a read-only shared view");
      }
      const outputRoot = resolve(request.args.cwd, request.args.outDir);
      await mkdir(outputRoot, { recursive: true });
      const files: CliResultByVerb["export"]["files"] = [];
      const exportedAt = new Date(nowMs()).toISOString();
      for (const thread of selected) {
        const messages = await context.store.listMessages({
          workspaceId: context.workspaceId,
          threadId: thread.thread.id,
        });
        const result = await buildThreadContent(chats, thread, messages);
        const channelDir = join(outputRoot, nameSlug(thread.group.slug) || "chat");
        await mkdir(channelDir, { recursive: true });
        const publicThreadId = cliThreadId(thread.thread.id);
        const path = join(channelDir, `${safePathSegment(publicThreadId)}.md`);
        const provenance = `<!-- exported from dohc chat thread ${publicThreadId} at ${exportedAt} -->`;
        await writeFile(path, `${provenance}\n${renderThreadMarkdown(result)}`, "utf8");
        files.push({ threadId: publicThreadId, path });
      }
      return { files };
    }
    default:
      break;
  }
}

// The socket's reader of each declared read the window does not offer. It
// reads as the caller the socket admitted, after the read's own rules.
const SOCKET_READERS: {
  readonly [Verb in SocketReadVerb]: (
    request: Extract<CliRequest, { verb: Verb }>,
    context: CliWorkspaceContext,
    options: CliServerOptions,
  ) => Promise<z.input<(typeof DECLARED_VERBS)[Verb]["result"]>>;
} = {
  canvasList: (_request, context, options) => listCanvases(context, options),
  automationHost: (_request, context, options) =>
    ownerSetup(context, options).readHost(context.workspaceId),
  webhookList: (_request, context, options) =>
    ownerSetup(context, options).listWebhooks(context.workspaceId),
  secretList: async (_request, context, options) => {
    if (context.readOnly) {
      throw new CliCommandError(
        "Only the owner's own agents can list workspace secrets. Run it from your own workspace's folder.",
      );
    }
    if (!options.agentSetup) throw new CliCommandError("Workspace secrets are unavailable here.");
    if (agentRunActive("ownerSetup", context, options)) {
      throw new CliCommandError("Automation-chained agent runs can't list workspace secrets.");
    }
    return options.agentSetup.listSecrets(context.workspaceId);
  },
  canvasRead: (request, context, options) =>
    roomCanvas(context, options, {
      ...(request.args.canvas !== undefined ? { canvas: request.args.canvas } : {}),
    }),
};

// Reads one declared verb in the request's workspace.
async function dispatchDeclaredRead(
  { request, workspace, open }: Extract<AdmittedCall, { at: "registry" }>,
  options: CliServerOptions,
): Promise<unknown> {
  const { verb } = request;
  if (!isWindowReadVerb(verb)) {
    // open() applies the read-only rule after the caller's checks.
    const context = await open();
    const read = SOCKET_READERS[verb] as (
      request: CliRequest,
      context: CliWorkspaceContext,
      options: CliServerOptions,
    ) => Promise<unknown>;
    return withCallerPaths(request, context, (rebased) => read(rebased, context, options));
  }
  const read = options.reads?.[verb] as
    | ((workspace: CliRegistryWorkspace, input: object) => Promise<unknown>)
    | undefined;
  const { cli, admission } = DECLARED_VERBS[verb];
  if (!read) throw new CliCommandError(cli.unavailable);
  // open() refuses a read-only workspace by the read's rule, after the caller's checks.
  if (workspace.readOnly && admission.readOnlyWorkspace !== "handler-decides") await open();
  if (request.verb === "chatLinks" && "group" in request.args) {
    // `dohc chat links` names a Group, read as the caller's chat. A Group
    // without a wire id has no links to read.
    const context = await open();
    await notifyRead(options, context, chatReadTarget(request));
    const channel = resolveChannel(
      request.args.group,
      await loadChannels(chatsHost(context, options)),
    );
    const channelWireId = await context.store
      .getChannelWireId({
        workspaceId: context.workspaceId,
        channelId: channel.engine.id,
      })
      .catch(() => null);
    return channelWireId === null
      ? null
      : read(workspace, { channelWireId, cursor: request.args.cursor });
  }
  const rule = pathRuleOf(request);
  const paths = rule && (await callerPaths(workspace, request.args.cwd));
  const {
    cwd: _cwd,
    actor: _actor,
    agentId: _agentId,
    ...input
  } = (paths ? rule(request, paths, workspace) : request).args;
  const answer = await read(workspace, input);
  return paths ? paths.result(answer) : answer;
}

// The rows a Room's run may read: outside every Room, or from a message in one it may read.
async function roomRows<T>(
  rows: T[],
  room: CliWorkspaceContext["roomReads"],
  chat: (row: T) => { threadId?: string; messageId?: string } | undefined,
): Promise<T[]> {
  if (!room) return rows;
  const shown = await Promise.all(
    rows.map(async (row) => {
      const at = chat(row);
      return at?.threadId ? await room.visible(at.threadId, at.messageId) : true;
    }),
  );
  return rows.filter((_, index) => shown[index]);
}

// In a Room it takes no part in now, an agent deletes only what it wrote
// there. The message's own thread places it. The home's shares are listed
// first, as for the agent's writes, and `beforeSend` checks again just
// before the relay is asked. Anyone else deletes as before.
async function agentDelete(
  options: CliServerOptions,
  context: CliWorkspaceContext,
  messageId: string,
): Promise<{ threadId?: string; beforeSend?(): void }> {
  const rooms = context.agentRooms;
  if (!rooms) return {};
  const message = await context.store
    .getMessage({ workspaceId: context.workspaceId, messageId })
    .catch(() => undefined);
  if (!message) throw new CliCommandError(`no such message: ${messageId}`);
  const { threadId } = message;
  if (await options.chatWrites.agentWrote(context.workspaceId, message, context.writer.agent.id))
    return { threadId };
  const room = await rooms.roomOf(threadId);
  if (room && rooms.standing(room) !== "open")
    await options.chatWrites.roomChecked(context.workspaceId);
  const beforeSend = () => {
    const standing = rooms.standing(room);
    if (standing !== "open")
      throw new CliCommandError(agentDeletesOwn(standing, context.writer.agent.kind !== "unnamed"));
  };
  beforeSend();
  return { threadId, beforeSend };
}

// The rows an agent caller lists: none that opens a message in a Room it
// takes no part in. A row that opens only a thread counts from `madeAtMs`.
async function agentRows<T>(
  rows: T[],
  context: CliWorkspaceContext,
  chat: (row: T) => { threadId?: string; messageId?: string; madeAtMs: number } | undefined,
): Promise<T[]> {
  const rooms = context.agentRooms;
  if (!rooms) return rows;
  const placed = await Promise.all(
    rows.map(async (row) => {
      const opens = chat(row);
      if (!opens?.threadId) return { room: null, at: undefined };
      const { messageId } = opens;
      const [room, message] = await Promise.all([
        rooms.roomOf(opens.threadId),
        messageId
          ? context.store
              .getMessage({ workspaceId: context.workspaceId, messageId })
              .catch(() => undefined)
          : null,
      ]);
      // A message that can't be read counts as sent while any share lasted.
      return {
        room,
        at: message === undefined ? -Infinity : (message?.createdAtMs ?? opens.madeAtMs),
      };
    }),
  );
  return rows.filter((_, index) => rooms.open(placed[index]!.room, placed[index]!.at));
}

type ChatRow = { kind?: string; threadId?: string; messageId?: string };
const chatRow = (row: ChatRow) => (row.kind === undefined || row.kind === "chat" ? row : undefined);

// A chat read's answer as a Room's run may read it: chat links, file mentions,
// and search hits with their chat edges and neighbours.
async function roomAnswer(
  request: Extract<AdmittedCall, { at: "registry" }>["request"],
  answer: unknown,
  room: NonNullable<CliWorkspaceContext["roomReads"]>,
): Promise<unknown> {
  if (!answer) return answer;
  if (request.verb === "chatLinks") {
    const page = answer as { entries: ChatRow[] };
    return { ...page, entries: await roomRows(page.entries, room, chatRow) };
  }
  if (request.verb === "chatFileMentions") {
    type Entry = { attachment: ChatRow; thread: { id: string; title: string } };
    const page = answer as { entries: Entry[] };
    const entries = await roomRows(page.entries, room, (entry) => entry.attachment);
    return {
      ...page,
      entries: await Promise.all(
        entries.map(async (entry) => {
          const title = await room.heading(entry.thread.id);
          return title === null ? entry : { ...entry, thread: { ...entry.thread, title } };
        }),
      ),
    };
  }
  type Hit = ChatRow & { id: string; title: string; matchedTerms: string[]; related: ChatRow[] };
  type Neighbor = ChatRow & { via: { fromId: string }[] };
  const found = answer as { results: Hit[]; neighbors: Neighbor[] };
  const edge = (row: ChatRow) => (row.kind === "chat" ? { threadId: row.threadId } : undefined);
  // A Room hit is scored over every message in its thread, and its file edges
  // can come from anyone's messages, so it keeps only its heading and snippet.
  const hits = await Promise.all(
    (await roomRows(found.results, room, chatRow)).map(async (hit) => {
      const title = hit.kind === "chat" && hit.threadId && (await room.heading(hit.threadId));
      return title
        ? { hit: { ...hit, title, matchedTerms: [], related: [] }, room: true }
        : { hit: { ...hit, related: await roomRows(hit.related, room, edge) }, room: false };
    }),
  );
  const reached = new Set(hits.filter((found) => !found.room).map(({ hit }) => hit.id));
  return {
    ...found,
    results: hits.map(({ hit }) => hit),
    neighbors: (await roomRows(found.neighbors, room, edge))
      .filter((near) => near.via.length === 0 || near.via.some((via) => reached.has(via.fromId)))
      .map((near) => ({ ...near, via: near.via.filter((via) => reached.has(via.fromId)) })),
  };
}

async function dispatchAccount(
  request: Extract<CliRequest, { verb: "accountDeletePreview" | "accountDelete" }>,
  options: CliServerOptions,
): Promise<unknown> {
  if (!options.serverAccount) throw new CliCommandError("Server accounts are unavailable.");
  if (request.verb === "accountDeletePreview") return options.serverAccount.preview();
  const { server, previewToken, password } = request.args;
  return options.serverAccount.delete({ server, previewToken, password });
}

const chatWaiters = new WeakMap<CliServerOptions, ChatMessageWaiters>();
// A wait walks its reader's requests this many at a time, and returns at
// most WATCH_BATCH of them.
const WATCH_PAGE = 200;
const WATCH_BATCH = 100;
// The most message bytes one answer carries, so it fits an MCP client's tool
// result. A first message past it still comes alone.
export const WATCH_BATCH_MAX_BYTES = 96 * 1024;
const MAX_WATCH_SEEN = 50_000;
// `reader` is the id of the agent you run, `run:<id>` for a run dohc started,
// or null for unnamed agents. Each seen request is its time and message id.
const watchCursorSchema = z
  .object({
    v: z.literal(2),
    workspaceId: z.string(),
    group: z.string().nullable(),
    thread: z.string().nullable(),
    reader: z.string().nullable(),
    seen: z
      .array(z.tuple([z.number().int().nonnegative(), z.string().min(1).max(500)]))
      .max(MAX_WATCH_SEEN),
  })
  .strict();
type WatchSeen = [createdAtMs: number, messageId: string];

function compareWatchSeen([leftAt, leftId]: WatchSeen, [rightAt, rightId]: WatchSeen): number {
  return leftAt - rightAt || (leftId < rightId ? -1 : leftId > rightId ? 1 : 0);
}

// A run dohc started waits as its run's reader: for the requests its agent
// was woken for, which include replies in threads it posted in. Any other
// agent waits as itself or as the unnamed agent.
async function watchMessages(
  request: Extract<CliRequest, { verb: "watch" }>,
  context: CliWorkspaceContext,
  options: CliServerOptions,
  connectionSignal?: AbortSignal,
): Promise<CliResultByVerb["watch"]> {
  const runId = context.run?.runId ?? null;
  const reader = chatAgentReader(context, runId);
  const scope = {
    v: 2 as const,
    workspaceId: context.workspaceId,
    group: request.args.group ?? null,
    thread: request.args.thread ?? null,
    reader: context.connected?.agentId ?? (runId === null ? null : `run:${runId}`),
  };
  let seen: WatchSeen[] = [];
  if (request.args.cursor !== undefined) {
    try {
      const cursor = watchCursorSchema.parse(
        JSON.parse(Buffer.from(request.args.cursor, "base64url").toString("utf8")),
      );
      if (
        cursor.workspaceId !== scope.workspaceId ||
        cursor.group !== scope.group ||
        cursor.thread !== scope.thread ||
        cursor.reader !== scope.reader
      )
        throw new Error("scope");
      seen = cursor.seen;
    } catch {
      throw new CliCommandError(
        "This chat cursor is invalid for this agent, workspace or filter. Watch again without a cursor.",
      );
    }
  }
  const encode = (entries: WatchSeen[]) => {
    const cursor = Buffer.from(JSON.stringify({ ...scope, seen: entries })).toString("base64url");
    if (entries.length > MAX_WATCH_SEEN || cursor.length > 1_048_576)
      throw new CliCommandError(
        "The chat cursor is full. Mark processed threads read, then watch without a cursor.",
      );
    return cursor;
  };
  // The Group and thread filters resolve once, before the wait.
  let channelId: string | undefined;
  let threadId: string | undefined;
  if (request.args.group !== undefined || request.args.thread !== undefined) {
    const chats = chatsHost(context, options);
    const channels = await loadChannels(chats);
    if (request.args.group !== undefined) {
      const group = exactChannel(request.args.group, channels);
      if (!group) throw new CliCommandError("Group not found. Use chat groups to choose a Group.");
      channelId = group.engine.id;
    }
    if (request.args.thread !== undefined)
      threadId = (await findThread(chats, channels, request.args.thread)).thread.id;
  }
  const empty = { messages: [], cursor: request.args.cursor ?? encode([]) };
  const seenIds = new Set(seen.map(([, messageId]) => messageId));
  let waiters = chatWaiters.get(options);
  if (!waiters) chatWaiters.set(options, (waiters = new ChatMessageWaiters()));
  const signals = [connectionSignal, context.signal].filter(
    (value): value is AbortSignal => value !== undefined,
  );
  // An agent you run reads as listening until the wait ends, aborts or times out.
  const endWait = context.connected ? options.agentWaiting?.(context.connected.agentId) : undefined;
  // What each answer's walk returned, with each request's thread, and the
  // seen requests it kept.
  type Walk = {
    kept: WatchSeen[];
    returned: WatchSeen[];
    threads: string[];
    messages: CliResultByVerb["watch"]["messages"];
  };
  const walks = new WeakMap<object, Walk>();
  // The walk with only the requests `keep` keeps. One left out stays unseen.
  const narrow = (walk: Walk, keep: (threadId: string, at: number) => boolean): Walk => {
    const keeps = walk.returned.map(([at], index) => keep(walk.threads[index]!, at));
    if (keeps.every(Boolean)) return walk;
    const kept = <T>(rows: T[]) => rows.filter((_, index) => keeps[index]);
    return {
      kept: walk.kept,
      returned: kept(walk.returned),
      threads: kept(walk.threads),
      messages: kept(walk.messages),
    };
  };
  // An answer as it goes out: a request in a Room the agent can't take part
  // in now stays out, and unseen. A run counts what goes as given, and after
  // that, what is now known shared stays out for good.
  const settle = async (result: CliResultByVerb["watch"]) => {
    const found = walks.get(result);
    const rooms = context.agentRooms;
    if (!found) return result;
    let walk = rooms ? narrow(found, (thread, at) => rooms.openAt(thread, at)) : found;
    if (runId !== null && walk.returned.length > 0) {
      await context.dispatchStore.coverDeliveredRequests({
        workspaceId: context.workspaceId,
        runId,
        messageIds: walk.returned.map(([, messageId]) => messageId),
      });
      if (rooms)
        walk = narrow(
          walk,
          (thread, at) => rooms.openAt(thread, at) || rooms.standingAt(thread) === "unchecked",
        );
    }
    return walk === found
      ? result
      : { messages: walk.messages, cursor: encode([...walk.kept, ...walk.returned]) };
  };
  // While a Room keeps a request out until dohc checks it again, the watch
  // waits on the home's Rooms, so their checks go on.
  let roomWait: (() => void) | undefined;
  let ended = false;
  const waitOnRooms = (waits: boolean) => {
    if (waits && !ended) roomWait ??= options.waitRoom?.(context.workspaceId);
    else {
      roomWait?.();
      roomWait = undefined;
    }
  };
  const waited = waiters.wait<CliResultByVerb["watch"]>({
    signal: signals.length ? AbortSignal.any(signals) : undefined,
    timeoutMs: request.args.timeoutMs ?? CHAT_WATCH_TIMEOUT_MS,
    empty,
    subscribe: (listener) => subscribeChatWrites(context.workspaceId, listener),
    refresh: () => {
      void notifyRead(options, context, threadId ? { threadId } : undefined);
    },
    // Walk the reader's requests from the start, skipping the seen ones,
    // until the batch is full or the walk reaches the end. A late arrival
    // with an older time is still met.
    query: async () => {
      const asked = context.agentRooms?.asked() ?? 0;
      const messages: CliResultByVerb["watch"]["messages"] = [];
      const returned: WatchSeen[] = [];
      const threads: string[] = [];
      const met = new Set<string>();
      const leftOut = new Set<string>();
      let bytes = 0;
      let stoppedAt: WatchSeen | null = null;
      let after: { createdAtMs: number; messageId: string } | undefined;
      walk: for (;;) {
        const page = await context.store.listAgentRequestsPage({
          workspaceId: context.workspaceId,
          reader,
          ...(channelId === undefined ? {} : { channelId }),
          ...(threadId === undefined ? {} : { threadId }),
          ...(after === undefined ? {} : { after }),
          limit: WATCH_PAGE,
        });
        for (const messageId of requestsLeftOut(page)) leftOut.add(messageId);
        for (const unread of page.requests) {
          if (seenIds.has(unread.messageId)) {
            met.add(unread.messageId);
            continue;
          }
          // A run takes only people's requests. An automation's wake stays
          // for the run it starts, which can only reply.
          if (runId !== null && unread.author.kind !== "human") continue;
          const message = {
            threadId: cliThreadId(unread.threadId),
            messageId: cliMessageId(unread.messageId),
            group: unread.channel ? groupForCli(unread.channel) : FILES_GROUP,
            author: { kind: unread.author.kind, displayName: unread.author.displayName },
            createdAtMs: unread.createdAtMs,
            text: unread.body,
          };
          const size = Buffer.byteLength(JSON.stringify(message));
          if (
            messages.length === WATCH_BATCH ||
            (messages.length > 0 && bytes + size > WATCH_BATCH_MAX_BYTES)
          ) {
            stoppedAt = [unread.createdAtMs, unread.messageId];
            break walk;
          }
          messages.push(message);
          returned.push([unread.createdAtMs, unread.messageId]);
          threads.push(unread.threadId);
          bytes += size;
        }
        const last = page.requests.at(-1);
        if (!page.more || !last) break;
        after = { createdAtMs: last.createdAtMs, messageId: last.messageId };
      }
      // A seen request the walk met is still unread, and so is one a Room
      // kept out of it. One past where it stopped was not reached. Any other
      // is read now, so it drops.
      const kept = seen.filter(
        (entry) =>
          met.has(entry[1]) ||
          leftOut.has(entry[1]) ||
          (stoppedAt !== null && compareWatchSeen(entry, stoppedAt) >= 0),
      );
      const found = { messages, cursor: encode([...kept, ...returned]) };
      walks.set(found, { kept, returned, threads, messages });
      waitOnRooms((context.agentRooms?.asked() ?? 0) > asked);
      return found;
    },
  });
  const answered = waited
    .finally(() => {
      ended = true;
      waitOnRooms(false);
    })
    .then(settle);
  if (!endWait) return answered;
  // A refused or aborted wait clears at once; an answered one holds briefly.
  return answered.then(
    (result) => {
      endWait();
      return result;
    },
    (error: unknown) => {
      endWait(false);
      throw error;
    },
  );
}

async function dispatchWorkspaceStatus(
  request: Extract<CliRequest, { verb: "workspaceStatus" }>,
  options: CliServerOptions,
): Promise<CliResultByVerb["workspaceStatus"]> {
  if (!options.readWorkspaceStatus) {
    return { ok: false as const, reason: "Workspace status is unavailable." };
  }
  const workspace = await resolveCliWorkspace(request.args.cwd, options.listWorkspaces());
  if (!workspace) throw new CliCommandError("dohc: not inside a dohc workspace");
  const root = await realpath(workspace.rootPath);
  const folder = await pathUnderRoot(root, await realpath(request.args.cwd));
  const mountedShare =
    folder !== null && isSharedWithMePath(relative(root, folder).split(sep).join("/"));
  return await options.readWorkspaceStatus(workspace, { mountedShare });
}

function failureLine(error: string): string {
  const response = cliTransportResponseSchema.parse({
    protocolVersion: CLI_PROTOCOL_VERSION,
    ok: false,
    error,
  });
  return `${JSON.stringify(response)}\n`;
}

function readCliEnvelope(line: string, token: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    raw = null;
  }

  const auth = authEnvelopeSchema.safeParse(raw);
  if (!auth.success || !tokenMatches(token, auth.data.token))
    return { error: "dohc: CLI authentication failed" };

  const version = versionEnvelopeSchema.safeParse(raw);
  if (!version.success)
    return {
      error: "dohc: CLI/app version mismatch: restart dohc and your agent's dohc MCP server.",
    };
  if (version.data.protocolVersion !== CLI_PROTOCOL_VERSION)
    return {
      error: `dohc: ${cliVersionMismatch(version.data.protocolVersion, CLI_PROTOCOL_VERSION)}`,
    };
  if ("base64Length" in auth.data) {
    const header = cliUploadHeaderSchema.safeParse(raw);
    if (!header.success) return { error: "dohc: invalid CLI request" };
    return { header: header.data };
  }
  return { raw };
}

export async function handleCliRequestLine(
  line: string,
  token: string,
  options: CliServerOptions,
  signal?: AbortSignal,
): Promise<string> {
  const envelope = readCliEnvelope(line, token);
  if (envelope.error || envelope.header)
    return failureLine(envelope.error ?? "dohc: invalid CLI request");
  return handleCliRequest(envelope.raw, options, signal);
}

async function handleCliRequest(
  raw: unknown,
  options: CliServerOptions,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = cliRequestSchema.safeParse(raw);
  if (!parsed.success) return failureLine("dohc: invalid CLI request");

  const startedAtMs = Date.now();
  const capabilityId = cliCapabilityId(parsed.data);
  const isWrite = isCliWriteRequest(parsed.data);
  const door = parsed.data.door ?? "cli";
  const reportTool = (outcome: "ok" | "error" | "refused") => {
    try {
      options.onToolInvoked?.({
        door,
        capabilityId,
        outcome,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
    } catch {
      /* Measurement cannot fail the command. */
    }
  };

  try {
    // The caller's door labels counting only; authority never receives it. The
    // run and agent secrets only prove who is asking; no verb receives them.
    const { door: _door, runSecret, agentSecret, workspaceId, ...request } = parsed.data;
    const completion = { replayed: false };
    const admitted = await admitSocketCall(
      request,
      { runSecret, agentSecret, workspaceId, signal },
      options,
    );
    const unvalidated = await dispatchAdmitted(
      admitted,
      options,
      runSecret,
      door,
      signal,
      completion,
    );
    const result = parseCliResult(parsed.data.verb, unvalidated);
    const response = cliTransportResponseSchema.parse({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result,
    });
    const invocation = completion.replayed ? null : cliUsageInvocation(parsed.data, result);
    if (invocation) {
      try {
        options.recordSuccess?.(invocation);
      } catch {
        /* Measurement cannot fail the command. */
      }
    }
    const replayed =
      completion.replayed ||
      (result !== null &&
        typeof result === "object" &&
        "replayed" in result &&
        result.replayed === true);
    if (!replayed) {
      const outcome = cliToolOutcome(parsed.data, result, admitted.at === "refused");
      if (isWrite || outcome !== "ok") reportTool(outcome);
    }
    return `${JSON.stringify(response)}\n`;
  } catch (error) {
    if (!signal?.aborted) {
      reportTool(error instanceof CliCommandError ? "refused" : "error");
    }
    return failureLine(cliErrorLine(error));
  }
}

async function dispatchAdmitted(
  admitted: AdmittedCall,
  options: CliServerOptions,
  runSecret: string | undefined,
  door: "cli" | "mcp",
  signal: AbortSignal | undefined,
  completion: { replayed: boolean },
): Promise<unknown> {
  switch (admitted.at) {
    case "refused":
      return admitted.answer;
    case "device": {
      const { request } = admitted;
      if (isUpdateRequest(request))
        return dispatchUpdate(request, admitted.workspace, options, runSecret);
      if (isEndedCopyRequest(request))
        return dispatchEndedCopy(request, admitted.workspace, options);
      if (request.verb === "workspaceStatus") return dispatchWorkspaceStatus(request, options);
      return dispatchAccount(request, options);
    }
    case "registry": {
      const { request, open } = admitted;
      // These read chats outside the workspace's store, so a Room's run filters their answers.
      // The workspace opens only once there's an answer to filter.
      const room =
        (request.verb === "chatLinks" ||
          request.verb === "chatFileMentions" ||
          request.verb === "workspaceSearch") &&
        options.anyRoomRun();
      const answer = await dispatchDeclaredRead(admitted, options);
      if (!room) return answer;
      const reads = (await open()).roomReads;
      if (!reads) throw new CliCommandError("dohc can't confirm what this Room's run may read.");
      return roomAnswer(request, answer, reads);
    }
    case "workspace": {
      const { request, context } = admitted;
      if (isChatReadVerb(request.verb)) await notifyRead(options, context, chatReadTarget(request));
      if (request.verb === "watch") return watchMessages(request, context, options, signal);
      if (request.verb === "browser")
        return roomBrowser(request.args.request, context, options, signal);
      return withCallerPaths(request, context, (rebased) =>
        dispatchWorkspace(rebased, context, options, completion),
      );
    }
  }
}

function cliToolOutcome(
  request: CliRequest,
  result: CliResultByVerb[CliRequest["verb"]],
  refusal: boolean,
): "ok" | "error" | "refused" {
  if (refusal) return "refused";
  if (result && typeof result === "object") {
    if ("kind" in result && (result.kind === "refused" || result.kind === "collections-refused")) {
      return "refused";
    }
    if ("status" in result && result.status === "refused") return "refused";
    if ("kind" in result && result.kind === "partial") return "error";
    if (request.verb === "automationPress" && "ok" in result && !result.ok && "confirm" in result) {
      return "refused";
    }
    if (
      request.verb === "automationSwitch" &&
      "result" in result &&
      result.result &&
      typeof result.result === "object" &&
      "status" in result.result
    ) {
      const status = result.result.status;
      if (status === "written") return "ok";
      if (status === "unavailable" || status === "unknown") return "error";
      return "refused";
    }
    if ("ok" in result && !result.ok) return "error";
  }
  return "ok";
}

function attachSocketHandler(
  socket: Socket,
  token: string,
  options: CliServerOptions,
  sockets: Set<Socket>,
  inFlight: Set<Promise<void>>,
  uploads: Set<Socket>,
): void {
  sockets.add(socket);
  socket.setEncoding("utf8");
  const chunks: string[] = [];
  let receivedBytes = 0;
  let upload: { header: CliUploadHeader; parts: string[] } | undefined;
  let handled = false;
  const cancellation = new AbortController();
  const deadline = setTimeout(() => socket.destroy(), CLI_REQUEST_DEADLINE_MS);

  const fail = (message: string) => {
    handled = true;
    chunks.length = 0;
    upload = undefined;
    uploads.delete(socket);
    socket.end(failureLine(message));
  };

  socket.on("data", (chunk: string) => {
    if (handled) return;
    receivedBytes += Buffer.byteLength(chunk, "utf8");
    const index = upload?.parts.length ?? 0;
    const expected = upload
      ? Math.min(UPLOAD_PART_CHARS, upload.header.base64Length - index * UPLOAD_PART_CHARS)
      : 0;
    const prefix = `${index}:`;
    if (upload && receivedBytes > expected + prefix.length + 1)
      return fail("dohc: invalid Collection upload part");
    if (receivedBytes > MAX_REQUEST_BYTES)
      return fail("dohc: CLI request exceeds 14 MiB. Split the files into smaller batches.");
    const newline = chunk.indexOf("\n");
    chunks.push(newline === -1 ? chunk : chunk.slice(0, newline));
    if (newline === -1) return;
    const line = chunks.join("");
    chunks.length = 0;
    receivedBytes = 0;
    let raw: unknown;
    if (upload) {
      if (!line.startsWith(prefix) || line.length !== expected + prefix.length)
        return fail("dohc: invalid Collection upload part");
      upload.parts.push(line.slice(prefix.length));
      if (upload.parts.length * UPLOAD_PART_CHARS < upload.header.base64Length) {
        socket.write(`${NEXT_UPLOAD_PART}\n`);
        return;
      }
      const { base64Length: _length, args, ...header } = upload.header;
      raw = {
        ...header,
        args: { ...args, request: { ...args.request, bytesBase64: upload.parts.join("") } },
      };
      upload = undefined;
    } else {
      const envelope = readCliEnvelope(line, token);
      if (envelope.error) return fail(envelope.error);
      if (envelope.header) {
        if (newline !== chunk.length - 1) return fail("dohc: invalid Collection upload part");
        if (uploads.size >= MAX_LARGE_UPLOADS)
          return fail(
            `dohc: At most ${MAX_LARGE_UPLOADS} large Collection uploads can run at once. ${uploads.size} are running. Retry with the same idempotencyKey.`,
          );
        uploads.add(socket);
        upload = { header: envelope.header, parts: [] };
        socket.write(`${NEXT_UPLOAD_PART}\n`);
        return;
      }
      raw = envelope.raw;
    }
    handled = true;
    clearTimeout(deadline);
    // Keep reading so a disconnected waiter delivers its FIN immediately.
    const task = handleCliRequest(raw, options, cancellation.signal)
      .then((response) => {
        socket.end(response);
      })
      .catch((error) => {
        options.onError?.(error);
        socket.destroy();
      })
      .finally(() => {
        uploads.delete(socket);
        inFlight.delete(task);
      });
    inFlight.add(task);
  });
  socket.on("error", () => undefined);
  socket.on("end", () => {
    cancellation.abort();
    if (upload) fail("dohc: incomplete Collection upload");
  });
  socket.on("close", () => {
    cancellation.abort();
    clearTimeout(deadline);
    if (!handled) uploads.delete(socket);
    sockets.delete(socket);
  });
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolveListen, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

export async function startCliServer(options: CliServerOptions): Promise<CliServerHandle> {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";

  // Windows ignores this mode; directory access depends on the inherited stateDir ACL.
  await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  // Windows chmod does not set a DACL; directory access still depends on its inherited ACL.
  await chmod(options.stateDir, 0o700);
  // The provenance restore runs before the platform-aware endpoint is chosen.
  // Both are needed, restore first.
  await restoreCliServerRuntime(options);
  const endpointPath = join(options.stateDir, CLI_ENDPOINT_FILE);
  const socketPath = isWindows
    ? `\\\\.\\pipe\\dohc-cli-${randomBytes(16).toString("hex")}`
    : join(options.stateDir, CLI_SOCKET_FILE);
  const tokenPath = join(options.stateDir, CLI_TOKEN_FILE);
  const endpointArtifactPath = isWindows ? endpointPath : socketPath;
  await Promise.all([rm(endpointArtifactPath, { force: true }), rm(tokenPath, { force: true })]);
  const token = randomBytes(32).toString("hex");
  // Windows ignores this mode; token secrecy depends on the inherited stateDir ACL.
  await writeFile(tokenPath, `${token}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  // Windows chmod does not set a DACL; token secrecy still depends on the inherited ACL.
  await chmod(tokenPath, 0o600);

  const sockets = new Set<Socket>();
  const inFlight = new Set<Promise<void>>();
  const uploads = new Set<Socket>();
  const server = createServer((socket) =>
    attachSocketHandler(socket, token, options, sockets, inFlight, uploads),
  );
  server.maxConnections = MAX_SOCKET_CONNECTIONS;
  try {
    await listen(server, socketPath);
    if (isWindows) {
      // Windows ignores this mode; pipe-name secrecy depends on the inherited stateDir ACL.
      await writeFile(endpointPath, `${socketPath}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      // Windows chmod does not set a DACL; pipe-name secrecy still depends on that ACL.
      await chmod(endpointPath, 0o600);
    } else {
      await chmod(socketPath, 0o600);
    }
  } catch (error) {
    if (server.listening) {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    }
    await Promise.all([rm(endpointArtifactPath, { force: true }), rm(tokenPath, { force: true })]);
    disposeCliServerRuntime(options);
    throw error;
  }
  server.unref();
  server.on("error", (error) => options.onError?.(error));

  let closed = false;
  return {
    socketPath,
    tokenPath,
    async close() {
      if (closed) return;
      closed = true;
      chatWaiters.get(options)?.close();
      const serverClosed = closeServer(server);
      for (const socket of sockets) socket.destroy();
      await Promise.all([serverClosed, Promise.allSettled([...inFlight])]);
      await Promise.all([
        rm(endpointArtifactPath, { force: true }),
        rm(tokenPath, { force: true }),
      ]);
      disposeCliServerRuntime(options);
    },
  };
}
