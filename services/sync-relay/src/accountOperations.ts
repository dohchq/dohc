import { isCanvasLayoutPath } from "./canvasPaths";
import { readsAsLayout, sharedLayout } from "./sharedLayout";
import {
  serverOperationArgsSchemas,
  type CliResultByVerb,
  type ServerOperation,
} from "@dohc/cli/protocol";
import {
  chatFileFolder,
  ownedChatFileLinkScope,
} from "@dohc/automation-executor/chat-file-link-scope";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { agentIdForChannelWireId } from "@dohc/security-contract/chat-wire-ids";
import { isChatRunnerAgentId } from "@dohc/workspace-contracts/chat-wakes";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import type { ChatChannelType, ChatMessage, ChatThread } from "@dohc/workspace-contracts/engine";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { phoneWire } from "@dohc/workspace-contracts/phone-reads";
import {
  ChatsLiveAdapter,
  DaemonRefusalError,
  VersionedLiveAdapter,
} from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import {
  failure,
  groupForCli,
  listFileChats,
  listGroups,
  listGroupsWithThreads,
  listGroupThreads,
  OperationError,
  readChat,
  readThreadDispatchState,
  resolveChannel,
  showChat,
  type ChatReadStore,
  type ChatsHost,
} from "@dohc/workspace-operations/chats";
import {
  listFiles,
  readDocument,
  readText,
  type DocumentsHost,
  type FileListResult,
  type FilesHost,
  type TextReadResult,
} from "@dohc/workspace-operations/documents";
import { settledDocumentMarkdown, yDocToMarkdown } from "@dohc/ydoc-projection";
import { readsBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { isLossyMarkdown } from "@dohc/ydoc-projection/lossy-markdown";
import * as Y from "yjs";
import { currentAccountFeedCursor } from "./accountFeed";
import { replicaChatStore } from "./automationChatWrites";
import type { AutomationReplica } from "./automationReplicas";
import { badRequest, notFound, RelayError } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import { channelShown, memberChatAnswer, pathShown, type PhoneMember } from "./phoneMember";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import { commentFileOf } from "./storage/personalAgentChat";

// The reads an account makes through this server's copy of a workspace it
// owns or, on a phone, joined. The caller authenticates the account and
// decides what it can reach; this runs the read on the copy and keeps the
// engine's own failures, every secret file, and whatever a Member's reach
// hides out of the answer.

type MemberAccess = "read-write" | "read-only";
type ChatThreadResult = Extract<CliResultByVerb["chat"], { ok: true; thread: unknown }>;
export type AccountOperationResult =
  | CliResultByVerb[Exclude<ServerOperation, "listFiles" | "readText" | "groupsFull">]
  | (Extract<CliResultByVerb["documentRead"], { ok: true }> & { objectId: string })
  | (Extract<CliResultByVerb["fileChats"], { ok: true }> & { access?: MemberAccess })
  | (Omit<ChatThreadResult, "thread"> & {
      thread: ChatThreadResult["thread"] & { access?: MemberAccess };
    })
  | PhoneGroupsResult
  | (Extract<FileListResult, { ok: true }> & { settled?: true })
  | Extract<FileListResult, { ok: false }>
  | TextReadResult
  | PageTooLargeResult
  | MissingResult;

/**
 * The phone's chat list: an agent's chat named as the account's computers name its agent, and marked archived when no
 * computer has it, as a desktop files one whose agent isn't in its Settings. Only the phone's route adds `archived`.
 */
type GroupsResult = CliResultByVerb["groupsFull"];
type PhoneGroupsResult =
  | GroupsResult
  | (Extract<GroupsResult, { ok: true }> & {
      groups: Array<
        Extract<GroupsResult, { ok: true }>["groups"][number] & {
          archived?: true;
          fileFolder?: string | null;
          type?: ChatChannelType;
        }
      >;
    });

function phoneGroups(names: Map<string, string> | null, result: GroupsResult): PhoneGroupsResult {
  if (names === null || !result.ok) return result;
  return phoneWire("groupsFull", {
    ...result,
    groups: result.groups.map((group) => {
      const agentId =
        group.kind === "agent" && group.channelWireId
          ? agentIdForChannelWireId(group.channelWireId)
          : null;
      if (agentId === null || !isChatRunnerAgentId(agentId)) return group;
      const name = names.get(agentId);
      return name === undefined ? { ...group, archived: true as const } : { ...group, name };
    }),
  });
}

/**
 * The owner's chats, each Group with its type, as a member's has, and each chat with the folder a message's added files
 * go into, by the desktop's rule: none in a DM, and none in a Group whose shares don't cover its folder.
 */
async function withFileFolders(
  replica: AutomationReplica,
  input: AccountOperationInput,
  result: PhoneGroupsResult,
): Promise<PhoneGroupsResult> {
  if (!result.ok) return result;
  const chats = new ChatsLiveAdapter(replica.client, replica.workspace, {
    workspaceId: input.workspaceId,
  });
  const [channels, roster] = await Promise.all([
    chats.listChannels({ workspaceId: input.workspaceId }),
    input.roster?.() ?? null,
  ]);
  const byId = new Map(channels.map((channel) => [channel.channelId, channel]));
  return phoneWire("groupsFull", {
    ...result,
    groups: result.groups.map((group) => {
      const channel = byId.get(group.id);
      const fileFolder = channel
        ? chatFileFolder(
            ownedChatFileLinkScope(roster, channel, group.channelWireId ?? null),
            channel.folderPath ?? null,
          )
        : null;
      return {
        ...group,
        fileFolder,
        ...(channel && group.kind === "group" ? { type: channel.type } : {}),
      };
    }),
  });
}

/** A page whose file is over the desktop's editor limit, refused before the server fetches its body. */
export type PageTooLargeResult = { ok: false; reason: string; refusal: "too-large" };

/**
 * A page, chat or thread the copy doesn't hold. A secret file's page, and a thread on one, answer exactly this, word for
 * word, so the code says nothing a missing one wouldn't. Only this route adds it: the CLI's and the desktop's results
 * stay as the operations word them.
 */
export type MissingResult = { ok: false; reason: string; refusal: "missing" };

class PageTooLarge extends OperationError {
  constructor() {
    super("This page is too large to open here.");
  }
}

class PageMissing extends OperationError {
  constructor(path: string) {
    super(`No document at ${path}.`);
  }
}

export interface AccountOperationInput {
  /** The account that owns the workspace, whose copy this reads. */
  owner: string;
  /** A Member's or an Admin's reach, which narrows every answer, or null for the owner. */
  member: PhoneMember | null;
  workspaceId: string;
  /** The operation's name and arguments as the caller received them. */
  operation: string;
  args: unknown;
  /** Whose visit to the copy this is. Its signal ends the visit's waits. */
  visitor: Extract<CopyVisitor, { reason: "account" }>;
  /** Checks the caller's credential and reach again. It runs once the copy is open and again once it has synced. */
  authorize(): Promise<void>;
  /** The owner's share roster, which decides where an owned chat takes files, or null when it can't be read. */
  roster?(): Promise<RosterListing | null>;
}

type ParsedOperation = {
  [Operation in ServerOperation]: {
    operation: Operation;
    args: ReturnType<(typeof serverOperationArgsSchemas)[Operation]["parse"]>;
  };
}[ServerOperation];

export const ACCOUNT_READ_DEADLINE_MS = 12_000;

const CHAT_OPERATIONS: ReadonlySet<ServerOperation> = new Set([
  "groups",
  "threads",
  "groupsFull",
  "fileChats",
  "chat",
  "show",
]);

// The server's own path rules: the copies live on its disk.
const PLATFORM = process.platform;

/** Whether `name` is an operation this server answers. `changes` is not one: it names the change feed. */
export function isAccountOperation(name: string): name is ServerOperation {
  return Object.hasOwn(serverOperationArgsSchemas, name);
}

/**
 * Runs one read on the server's copy of `workspaceId` and answers its
 * result, with the change feed's cursor for what the copy had synced. An
 * unknown operation, a workspace the owner cannot open, and a copy whose
 * owner changed reject with not-found; a full server rejects with
 * server_busy; arguments outside the operation's schema, and the
 * operation's own refusals, reject with bad_request.
 *
 * The caller's duties:
 * - Authenticate the caller and check that `owner` owns the workspace before reading the arguments.
 * - Pass `member` for anyone but the owner, and only from the phone's Bearer route.
 * - Pass `phone: true` only from the phone's Bearer route.
 * - With `phone: false`, enforce the caller's own reach and level in `authorize`.
 * - Make `authorize` throw notFound() for any loss of access.
 *
 * `authorize` runs once the copy opens, once it has synced, and once the
 * result is ready, before this returns it.
 */
export async function runAccountOperation(
  server: { storage: SyncRelayStorage; copies: ServerCopies },
  input: AccountOperationInput,
): Promise<{ result: AccountOperationResult; cursor: string }> {
  const request = parseOperation(input.operation, input.args);
  const signal = input.visitor.signal;
  const authorize = () => untilAborted(input.authorize(), signal);
  const spent: string[] = [];
  const lap = (step: string, since: number) =>
    spent.push(`${step}=${Math.round(performance.now() - since)}ms`);
  const timed = async <T>(step: string, work: Promise<T>) => {
    const since = performance.now();
    try {
      return await work;
    } finally {
      lap(step, since);
    }
  };
  const started = performance.now();
  try {
    return await server.copies.withServerCopy(
      input.owner,
      input.workspaceId,
      input.visitor,
      async (replica) => {
        lap("open", started);
        await authorize();
        // The sync brings the copy at least this far.
        const cursor = currentAccountFeedCursor(server.storage, input.workspaceId, input.member);
        const stale = !copyIsCurrent(server.storage, replica);
        await timed("sync", stale ? replica.sync(signal) : Promise.resolve());
        await authorize();
        const read = await timed(
          "read",
          untilAborted(
            answer(server.storage, replica, input.workspaceId, request, input.member),
            signal,
          ),
        );
        const memberResult =
          input.member !== null && CHAT_OPERATIONS.has(request.operation)
            ? memberChatAnswer(
                input.member,
                read,
                request.operation === "groupsFull"
                  ? server.storage.listChannelCreates(input.workspaceId)
                  : undefined,
              )
            : null;
        const result =
          memberResult !== null && input.member !== null
            ? attachMemberFileAccess(
                server.storage,
                input.workspaceId,
                input.member,
                request.operation,
                memberResult,
              )
            : request.operation === "groupsFull" && input.visitor.phone && input.member === null
              ? await withFileFolders(
                  replica,
                  input,
                  phoneGroups(
                    server.storage.declaredAgentNames({
                      accountId: input.owner,
                      workspaceId: input.workspaceId,
                    }),
                    read as GroupsResult,
                  ),
                )
              : read;
        await authorize();
        if (!("ok" in result) || result.ok)
          server.copies.hold(input.visitor.userId, input.workspaceId);
        return { result, cursor };
      },
    );
  } finally {
    console.info(`[account-reads] ${request.operation} ${spent.join(" ")}`);
  }
}

function attachMemberFileAccess(
  storage: SyncRelayStorage,
  workspaceId: string,
  member: PhoneMember,
  operation: ServerOperation,
  result: AccountOperationResult,
): AccountOperationResult {
  if (!("ok" in result) || !result.ok) return result;
  const accessAt = (path: string): MemberAccess =>
    member.selector.reach.levelAt(path) === "view" ? "read-only" : "read-write";
  if (operation === "fileChats" && "fileObjectId" in result && result.fileObjectId !== null)
    return phoneWire("fileChats", { ...result, access: accessAt(result.path) });
  if (operation === "chat" && "thread" in result) {
    const file = commentFileOf(storage, workspaceId, result.thread.id);
    if (file !== null && member.selector.reach.levelAt(file.filePath) !== null) {
      const active = typeof storage.objectCurrentPath(workspaceId, file.objectId) === "string";
      return phoneWire("chatThread", {
        ...result,
        thread: { ...result.thread, access: active ? accessAt(file.filePath) : "read-only" },
      });
    }
  }
  return result;
}

export async function withAccountReadDeadline<T>(
  requestSignal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ACCOUNT_READ_DEADLINE_MS);
  try {
    // Cancelling an upload still arriving would close the connection before the answer.
    return await untilAborted(
      read(AbortSignal.any([requestSignal, deadline.signal])),
      deadline.signal,
    );
  } catch (error) {
    if (deadline.signal.aborted && !requestSignal.aborted)
      throw new RelayError(
        "server_busy",
        "Your server took too long to read this workspace. Try again.",
        503,
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function copyIsCurrent(storage: SyncRelayStorage, replica: AutomationReplica): boolean {
  return (
    !replica.signal.aborted &&
    !replica.busy() &&
    storage.currentAutomationWorkspace(replica.workspaceId)?.incarnation === replica.incarnation &&
    replica.pulledHead >= storage.automationWorkspaceLogHead(replica.workspaceId)
  );
}

function parseOperation(operation: string, args: unknown): ParsedOperation {
  if (!isAccountOperation(operation)) throw notFound();
  const parsed = serverOperationArgsSchemas[operation].safeParse(args);
  if (!parsed.success) throw badRequest(`the arguments do not fit ${operation}`);
  return { operation, args: parsed.data } as ParsedOperation;
}

async function answer(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
  request: ParsedOperation,
  member: PhoneMember | null,
): Promise<AccountOperationResult> {
  const chats = serverChats(storage, replica, workspaceId, member);
  const files = () => serverFiles(storage, replica, workspaceId, member);
  try {
    switch (request.operation) {
      case "listFiles":
        return phoneWire(
          "listFiles",
          await serverFileList(storage, replica, workspaceId, member, () =>
            listFiles(files(), request.args, PLATFORM),
          ),
        );
      case "readText":
        return phoneWire("readText", await readText(files(), request.args.path, PLATFORM));
      case "groups":
        return await listGroups(chats);
      case "threads":
        return await listGroupThreads(chats, { group: request.args.group, reader: null });
      case "groupsFull":
        return phoneWire("groupsFull", await listGroupsWithThreads(chats));
      case "fileChats":
        return phoneWire("fileChats", await listFileChats(chats, request.args.path, PLATFORM));
      case "chat": {
        const read = await readChat(chats, request.args);
        if ("stream" in read) return phoneWire("chatStream", read);
        return phoneWire(
          "chatThread",
          read.ok || !(await chatMissing(chats, request.args))
            ? read
            : { ...read, refusal: "missing" },
        );
      }
      case "show": {
        const shown = await showChat(chats, request.args);
        return "stream" in shown ? shown : shown.thread;
      }
      case "documentRead": {
        let objectId: string | undefined;
        const result = await readDocument(
          serverDocuments(storage, replica, workspaceId, member, (id) => {
            objectId = id;
          }),
          request.args.path,
          PLATFORM,
        );
        return phoneWire(
          "documentRead",
          result.ok && objectId !== undefined ? { ...result, objectId } : result,
        );
      }
    }
  } catch (error) {
    if (error instanceof RelayError) throw error;
    // A document read rejects, so its failure is worded here, by the rule the chat host's results follow.
    if (error instanceof PageTooLarge)
      return phoneWire("documentRead", { ok: false, reason: error.message, refusal: "too-large" });
    if (error instanceof PageMissing)
      return phoneWire("documentRead", { ok: false, reason: error.message, refusal: "missing" });
    if (request.operation === "documentRead")
      return phoneWire(
        "documentRead",
        failure(error, `failed to read document: ${request.args.path}`, "operation-only"),
      );
    if (error instanceof OperationError) throw badRequest(error.message);
    throw error;
  }
}

function engineNotFound(error: unknown, kind: "thread-not-found" | "message-not-found"): boolean {
  if (error instanceof DaemonRefusalError)
    return error.wireCode === "INVALID_PARAMS" && error.message === kind;
  if (error instanceof EngineRequestError && error.wireError !== undefined)
    return error.wireError.code === "INVALID_PARAMS" && error.wireError.message === kind;
  return error instanceof Error && error.message === kind;
}

/** Whether an engine error reports that no such thread exists. */
export function isThreadNotFound(error: unknown): boolean {
  return engineNotFound(error, "thread-not-found");
}

function isMessageNotFound(error: unknown): boolean {
  return engineNotFound(error, "message-not-found");
}

/**
 * Whether a chat read that failed found no such chat: a thread the store doesn't list, which takes in a thread on a
 * secret file, or a group no name or ID resolves to. An engine that fails on the way says nothing about the chat.
 */
async function chatMissing(host: ChatsHost, args: ParsedChatArgs): Promise<boolean> {
  try {
    if ("threadId" in args) {
      if (host.exact) {
        try {
          await host.exact.getThread({ workspaceId: host.workspaceId, threadId: args.threadId });
          return false;
        } catch (error) {
          if (!isThreadNotFound(error)) return false;
        }
      }
      return !(await host.store.listThreads({ workspaceId: host.workspaceId })).some(
        (thread) => thread.id === args.threadId,
      );
    }
    const channels = (await host.store.listChannels({ workspaceId: host.workspaceId })).map(
      (engine) => ({ engine, cli: groupForCli(engine) }),
    );
    try {
      resolveChannel(args.group, channels);
      return false;
    } catch (error) {
      return error instanceof OperationError;
    }
  } catch {
    return false;
  }
}

type ParsedChatArgs = Extract<ParsedOperation, { operation: "chat" }>["args"];

// files.resolve answers at most this many targets at once.
const RESOLVE_BATCH = 128;

/**
 * Where an object's file is, for the chats that name it: at a path in the
 * copy's active version, unavailable (deleted, or never in the copy), or
 * hidden because it is, or last was, a secret file.
 */
type Placement = { kind: "placed"; path: string } | { kind: "unavailable" } | { kind: "hidden" };
type Place = (objectIds: readonly string[]) => Promise<ReadonlyMap<string, Placement>>;

/**
 * The chat operations' host over the copy. It never writes, so a read never
 * creates General. A thread on a deleted file stays readable, with its file
 * unavailable, as on the desktop. A thread on a secret file reads as missing,
 * and an attachment to one is left out. For a Member, so does a thread or an
 * attachment on a file their reach hides, and every chat but the Groups it
 * shows.
 */
export function serverChats(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
  member: PhoneMember | null = null,
): ChatsHost {
  const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
  const adapter = new ChatsLiveAdapter(replica.client, replica.workspace, { workspaceId });
  const chats = replicaChatStore(replica);
  const known = new Map<string, Placement>();
  // Each object is placed once in this read. An object the copy doesn't hold
  // is judged by where the relay's log last put it, and an object the relay
  // never saw by the hints its file's threads carry.
  const place: Place = async (objectIds) => {
    const wanted = [...new Set(objectIds)].filter((objectId) => !known.has(objectId));
    for (let start = 0; start < wanted.length; start += RESOLVE_BATCH) {
      const batch = wanted.slice(start, start + RESOLVE_BATCH);
      const { results } = await files.resolveFiles({
        workspaceId,
        targets: batch.map((objectId) => ({ objectId })),
        signal: replica.signal,
      });
      for (const [index, objectId] of batch.entries()) {
        const found = results[index];
        if (found?.status === "found") {
          known.set(
            objectId,
            pathShown(member, found.path)
              ? { kind: "placed", path: found.path }
              : { kind: "hidden" },
          );
          continue;
        }
        const last = storage.objectLastKnownPath(workspaceId, objectId);
        const hints =
          last === undefined
            ? (await chats.listThreadsForFile({ workspaceId, objectId })).map(
                (thread) => thread.linkedFile?.pathHint,
              )
            : [last];
        const shown =
          hints.every((hint) => pathShown(member, hint)) &&
          (member === null || member.selector.reach.objectVisible(objectId));
        known.set(objectId, shown ? { kind: "unavailable" } : { kind: "hidden" });
      }
    }
    return known;
  };
  const filtered = withoutSecretFiles(chats, place, member, adapter);
  return {
    workspaceId,
    store: filtered.store,
    exact: filtered.exact,
    fileObjectId: async (path) => {
      if (!pathShown(member, path)) return null;
      const [found] = (
        await files.resolveFiles({ workspaceId, targets: [{ path }], signal: replica.signal })
      ).results;
      return found?.status === "found" ? found.objectId : null;
    },
    filePath: async (objectId) => {
      const placement = (await place([objectId])).get(objectId);
      return placement?.kind === "placed" ? placement.path : null;
    },
    dispatch: (threadId) => readThreadDispatchState(adapter, workspaceId, threadId),
    writable: false,
    provisioned: () => undefined,
    errorDetail: "operation-only",
  };
}

/**
 * The store without the threads and attachments that name a secret file, by their hint or by where `place` puts their
 * object, and for a Member without the chats their reach hides. A thread's own decisions, reactions, messages and
 * projection answer only for a thread it lists.
 */
function withoutSecretFiles(
  store: ChatReadStore,
  place: Place,
  member: PhoneMember | null,
  adapter: ChatsLiveAdapter,
): { store: ChatReadStore; exact: NonNullable<ChatsHost["exact"]> } {
  const hidden = (
    placed: ReadonlyMap<string, Placement>,
    objectId: string | undefined,
    hint: string | undefined,
  ) =>
    !pathShown(member, hint) || (objectId !== undefined && placed.get(objectId)?.kind === "hidden");
  let channels: Promise<Awaited<ReturnType<ChatReadStore["listChannels"]>>> | undefined;
  const shownRows = (workspaceId: string) =>
    (channels ??= store.listChannels({ workspaceId }).then(async (rows) => {
      const shown = [];
      for (const row of rows) {
        const wireId = await store.getChannelWireId({ workspaceId, channelId: row.id });
        if (channelShown(member, wireId, row.kind)) shown.push(row);
      }
      return shown;
    }));
  let shownChannelIds: Promise<ReadonlySet<string>> | undefined;
  const shownChannels = (workspaceId: string) =>
    (shownChannelIds ??= shownRows(workspaceId).then((rows) => new Set(rows.map((row) => row.id))));
  const channelHidden = async (workspaceId: string, channelId: string | undefined) =>
    member !== null &&
    (channelId === undefined || !(await shownChannels(workspaceId)).has(channelId));
  // Threads this read already listed, placed as `place` placed them.
  const listed = new Set<string>();
  const threads = async <
    Thread extends Pick<ChatThread, "id" | "linkedFile" | "workspaceId" | "channelId">,
  >(
    rows: Thread[],
  ): Promise<Thread[]> => {
    const placed = await place(
      rows.flatMap((thread) => (thread.linkedFile ? [thread.linkedFile.objectId] : [])),
    );
    const kept: Thread[] = [];
    for (const thread of rows) {
      if (hidden(placed, thread.linkedFile?.objectId, thread.linkedFile?.pathHint)) continue;
      if (!thread.linkedFile && (await channelHidden(thread.workspaceId, thread.channelId)))
        continue;
      kept.push(thread);
    }
    for (const thread of kept) listed.add(thread.id);
    return kept;
  };
  const exact: NonNullable<ChatsHost["exact"]> = {
    getThread: async (input) => {
      // Load visible channels for Members before the lookup so missing and
      // hidden targets perform the exact same reads.
      const shown = member !== null ? await shownChannels(input.workspaceId) : null;
      let found: Awaited<ReturnType<ChatsLiveAdapter["getThread"]>>;
      try {
        found = await adapter.getThread(input);
      } catch (error) {
        if (isThreadNotFound(error)) throw new Error("thread-not-found");
        throw error;
      }
      // File-linked threads stay on the list path so exact lookup never adds a
      // resolveFiles round trip for hidden targets or diverges from listThreads
      // on linkedFile.pathHint.
      if (found.thread.linkedFile) throw new Error("thread-not-found");
      if (
        shown !== null &&
        (found.thread.channelId === undefined || !shown.has(found.thread.channelId))
      )
        throw new Error("thread-not-found");
      listed.add(found.thread.id);
      const rawChannel = found.channel;
      let channel = null;
      if (rawChannel && (shown === null || shown.has(rawChannel.channelId))) {
        const { channelId, ...rest } = rawChannel;
        channel = { ...rest, id: channelId };
      }
      return { ...found, channel };
    },
    getMessage: async (input) => {
      if (member !== null) await shownChannels(input.workspaceId);
      let found: ChatMessage;
      try {
        found = await adapter.getMessage(input);
      } catch (error) {
        if (isMessageNotFound(error)) {
          // Run the same exact thread lookup as a hidden message so missing and
          // hidden message targets perform identical engine reads.
          await adapter
            .getThread({ workspaceId: input.workspaceId, threadId: input.messageId })
            .catch((threadError: unknown) => {
              if (!isThreadNotFound(threadError)) throw threadError;
            });
          throw new Error("message-not-found");
        }
        throw error;
      }
      try {
        await exact.getThread({ workspaceId: input.workspaceId, threadId: found.threadId });
      } catch (error) {
        if (isThreadNotFound(error)) throw new Error("message-not-found");
        throw error;
      }
      const [shown] = await messages([found]);
      return shown!;
    },
  };
  const admit = async (workspaceId: string, threadId: string): Promise<void> => {
    if (listed.has(threadId)) return;
    // Fast path for visible threads via exact lookup; fall back on miss/hidden so Members
    // cannot distinguish a hidden thread from a missing one by read work.
    try {
      await exact.getThread({ workspaceId, threadId });
      return;
    } catch (error) {
      if (!isThreadNotFound(error)) throw error;
    }
    if (
      (await threads(await store.listThreads({ workspaceId }))).some(
        (thread) => thread.id === threadId,
      )
    )
      return;
    throw new OperationError(`chat thread not found: ${threadId}`);
  };
  const messages = async (rows: ChatMessage[]): Promise<ChatMessage[]> => {
    const placed = await place(
      rows.flatMap((row) =>
        row.attachments.flatMap((attachment) => (attachment.objectId ? [attachment.objectId] : [])),
      ),
    );
    return rows.map((row) => ({
      ...row,
      attachments: row.attachments.filter(
        (attachment) => !hidden(placed, attachment.objectId, attachment.pathHint),
      ),
    }));
  };
  return {
    store: {
      ...store,
      listChannels: async (input) =>
        member === null ? await store.listChannels(input) : await shownRows(input.workspaceId),
      getThreadProjection: async (input) => {
        if (member !== null) await admit(input.workspaceId, input.threadId);
        return await store.getThreadProjection(input);
      },
      listThreads: async (input) => await threads(await store.listThreads(input)),
      listThreadsForFile: async (input) => await threads(await store.listThreadsForFile(input)),
      listChannelThreads: async (input) => {
        if (await channelHidden(input.workspaceId, input.channelId)) return [];
        const summaries = await store.listChannelThreads(input);
        const kept = new Set(await threads(summaries.map((summary) => summary.thread)));
        return summaries.filter((summary) => kept.has(summary.thread));
      },
      listAgentUnreadThreads: async (workspaceId, reader) =>
        await threads(await store.listAgentUnreadThreads(workspaceId, reader)),
      listMessages: async (input) => {
        if (member !== null) await admit(input.workspaceId, input.threadId);
        return await messages(await store.listMessages(input));
      },
      listThreadDecisions: async (workspaceId, threadId) => {
        await admit(workspaceId, threadId);
        return await store.listThreadDecisions(workspaceId, threadId);
      },
      listReactions: async (input) => {
        await admit(input.workspaceId, input.threadId);
        return await store.listReactions(input);
      },
      listGroupStream: async (input) => {
        if (await channelHidden(input.workspaceId, input.channelId))
          throw new OperationError(`chat channel not found: ${input.channelId}`);
        const page = await store.listGroupStream(input);
        const shown = await messages(page.items.map((item) => item.message));
        return {
          ...page,
          items: page.items.map((item, index) => ({ ...item, message: shown[index]! })),
        };
      },
    },
    exact,
  };
}

/**
 * A hosted note's accepted state as Markdown, as the engine writes it, or null for a note in an
 * older format. The relay serves no such note live, and the engine rebuilds it from its file.
 */
function acceptedMarkdown(state: Uint8Array): string | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return readsBodySequence(doc) ? yDocToMarkdown(doc) : null;
  } finally {
    doc.destroy();
  }
}

/**
 * Whether text is a canvas layout's to a Member. The copy or a live page can hold text the relay
 * has no revision of yet, so this asks about the text itself.
 */
const layoutTextFor =
  (storage: SyncRelayStorage, workspaceId: string, member: PhoneMember | null) =>
  (objectId: string, text: string) =>
    member !== null && storage.wasLayout(workspaceId, objectId) && readsAsLayout(Buffer.from(text));

/**
 * Pages as the copy holds them. While the copy's active version is main, a
 * page the relay hosts live reads as its accepted state, the journal's
 * checkpoint and the updates after it, so an edit the relay accepted reads
 * before it settles into the file. Any other page, and a note in an older format, reads as its
 * settled file in the active version.
 * A lossy note reads as its file, as on the desktop. A page whose file is
 * over the desktop's editor limit is refused before its body is fetched.
 * Nothing here writes to the copy or sends anything.
 */
function serverDocuments(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
  member: PhoneMember | null,
  onObjectId?: (objectId: string) => void,
): DocumentsHost {
  const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
  const readsLayout = layoutTextFor(storage, workspaceId, member);
  return {
    async read(path) {
      const missing = new PageMissing(path);
      if (!pathShown(member, path)) throw missing;
      if (liveDocumentKindForPath(path) !== "richdoc")
        throw new OperationError(`${path} is not a Markdown document.`);
      const version = await files.getActiveVersion({ workspaceId });
      const file =
        version === null
          ? null
          : await files.readTextFile({
              workspaceId,
              versionId: version.id,
              path,
              maxBytes: LIVE_MARKDOWN_MAX_BYTES,
            });
      if (
        file?.contentKind === "text" &&
        (file.text === null || file.byteLength > LIVE_MARKDOWN_MAX_BYTES)
      )
        throw new PageTooLarge();
      if (file?.contentKind !== "text" || typeof file.text !== "string") throw missing;
      if (
        (member && storage.isLayoutRevision(workspaceId, file.objectId, file.blobSha256)) ||
        readsLayout(file.objectId, file.text)
      )
        throw missing;
      onObjectId?.(file.objectId);
      if (isLossyMarkdown(file.text)) return { path, markdown: file.text };
      const live =
        version?.kind === "main"
          ? storage.readAcceptedLiveDocument(workspaceId, path)
          : { kind: "none" as const };
      const accepted =
        live.kind === "cut" && live.cut.document.objectId === file.objectId
          ? acceptedMarkdown(
              Y.mergeUpdates([
                live.cut.checkpoint.bytes,
                ...live.cut.suffix.map((row) => row.bytes),
              ]),
            )
          : null;
      const markdown = accepted ?? settledDocumentMarkdown(file.text);
      if (readsLayout(file.objectId, markdown)) throw missing;
      return { path, markdown };
    },
  };
}

/**
 * The copy's file list, and whether it is settled: right until the feed reports
 * a file added, moved or removed. The copy can hold a change back, as a rename
 * behind an open conflict, and apply it later with nothing new in the log. So a
 * list is settled only when the copy held no work before it was read, and the
 * log then puts every file where it lists it.
 */
async function serverFileList(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
  member: PhoneMember | null,
  read: () => Promise<FileListResult>,
): Promise<FileListResult & { settled?: true }> {
  const { holdsWork } = replica;
  const list = await read();
  if (!list.ok || holdsWork) return list;
  const logged = storage
    .accountFeedFilePaths(workspaceId)
    .filter((file) => pathShown(member, file.path));
  const pathOf = new Map(logged.map((file) => [file.objectId, file.path]));
  const listed = new Set(list.files.map((file) => file.path));
  // A file kept in parts is in the log, but never in a Member's list.
  const leftOut = (objectId: string) => {
    const moment = member && storage.objectMoment({ workspaceId, objectId, versionId: "main" });
    return !!moment?.blobSha256 && storage.largeFiles.holds(workspaceId, moment.blobSha256);
  };
  return list.files.every((file) => pathOf.get(file.objectId) === file.path) &&
    logged.every((file) => listed.has(file.path) || leftOut(file.objectId))
    ? { ...list, settled: true }
    : list;
}

/**
 * The files in the copy's active version. A hidden file, or for a Member one
 * their reach hides or one kept in parts, is never listed, and reads as missing without asking the
 * engine. A text file over the desktop's editor limit is refused before its
 * body is fetched.
 */
function serverFiles(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
  member: PhoneMember | null,
): FilesHost {
  const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
  const readsLayout = layoutTextFor(storage, workspaceId, member);
  // A Member reads a layout as its shared copy, wherever the layout has moved.
  const readsSharedLayout = (path: string, objectId: string, sha256: string) =>
    member !== null &&
    (isCanvasLayoutPath(path) || storage.isLayoutRevision(workspaceId, objectId, sha256));
  return {
    async list() {
      const version = await files.getActiveVersion({ workspaceId });
      if (version === null) return [];
      return (await files.listTextFileMetadata({ workspaceId, versionId: version.id }))
        .filter(
          (file) =>
            pathShown(member, file.path) &&
            (member === null || !storage.largeFiles.holds(workspaceId, file.sha256)),
        )
        .map(({ path, objectId, contentKind, byteLength, sha256 }) => ({
          path,
          objectId,
          contentKind,
          // The size of a shared copy isn't known until it is read. Neither is whether a file that
          // was a layout still reads as one, when the relay has no revision of it yet.
          byteLength:
            readsSharedLayout(path, objectId, sha256) ||
            (member !== null && storage.wasLayout(workspaceId, objectId))
              ? null
              : byteLength,
        }));
    },
    async readText(path) {
      if (!pathShown(member, path)) return { kind: "missing" };
      const version = await files.getActiveVersion({ workspaceId });
      const file =
        version === null
          ? null
          : await files.readTextFile({
              workspaceId,
              versionId: version.id,
              path,
              maxBytes: LIVE_MARKDOWN_MAX_BYTES,
            });
      if (file === null) return { kind: "missing" };
      if (file.contentKind !== "text") return { kind: "binary" };
      if (file.text === null || file.byteLength > LIVE_MARKDOWN_MAX_BYTES)
        return { kind: "too-large", maxBytes: LIVE_MARKDOWN_MAX_BYTES };
      const layout =
        readsSharedLayout(path, file.objectId, file.blobSha256) ||
        readsLayout(file.objectId, file.text);
      const text = layout ? sharedLayout(Buffer.from(file.text)).toString("utf8") : file.text;
      return { kind: "text", text };
    },
    errorDetail: "operation-only",
  };
}
