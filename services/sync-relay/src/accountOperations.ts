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
import {
  PhoneFilesKnown,
  PhoneThreadKnown,
  phoneWire,
} from "@dohc/workspace-contracts/phone-reads";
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
import { currentAccountFeedCursor, pathShown } from "./accountFeed";
import { replicaChatStore } from "./automationChatWrites";
import type { AutomationReplica } from "./automationReplicas";
import { badRequest, notFound, RelayError } from "./errors";
import { commandStages, judgeOperation, readStages, receiptReader } from "./operationPublication";
import { untilAborted } from "./namedLiveFrameHost";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import { filesForPhone } from "./fileBlocks";
import { threadForPhone } from "./threadBlocks";

// The reads an account makes through this server's copy of a workspace it
// owns. The caller authenticates the account and decides what it can reach;
// this runs the read on the copy and keeps the engine's own failures and every
// secret file out of the answer.

type ChatThreadResult = Extract<CliResultByVerb["chat"], { ok: true; thread: unknown }>;
export type AccountOperationResult =
  | CliResultByVerb[Exclude<ServerOperation, "listFiles" | "readText" | "groupsFull">]
  | (Extract<CliResultByVerb["documentRead"], { ok: true }> & { objectId: string })
  | Extract<CliResultByVerb["fileChats"], { ok: true }>
  | ChatThreadResult
  | ReturnType<typeof threadForPhone>
  | PhoneGroupsResult
  | (Extract<FileListResult, { ok: true }> & { settled?: true })
  | ReturnType<typeof filesForPhone>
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

/** The whole list's answer, already filtered for the caller, with only the asked threads in it. `threadCount` stays whole. */
function onlyThreads(result: GroupsResult, asked: readonly string[] | undefined): GroupsResult {
  if (!asked || !result.ok) return result;
  const wanted = new Set(asked);
  return {
    ...result,
    groups: result.groups.map((group) => ({
      ...group,
      threads: group.threads.filter((thread) => wanted.has(thread.id)),
    })),
  };
}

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
 * The owner's chats, each Group with its type, and each chat with the folder a message's added files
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
}[ServerOperation] & {
  /** The blocks of the thread the phone says it holds (threadBlocks.ts). */
  known?: readonly string[];
  /** The blocks of the file list the phone says it holds (fileBlocks.ts). */
  knownFiles?: PhoneFilesKnown;
};

export const ACCOUNT_READ_DEADLINE_MS = 12_000;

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
  const request = parseOperation(input.operation, input.args, input.visitor.phone);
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
        const cursor = currentAccountFeedCursor(server.storage, input.workspaceId);
        const stale = !copyIsCurrent(server.storage, replica);
        const room =
          input.visitor.phone &&
          (request.operation === "chat" || request.operation === "groupsFull");
        await timed(
          "sync",
          stale ? replica.sync(signal, room ? "phone-read" : undefined) : Promise.resolve(),
        );
        await authorize();
        const read = await timed(
          "read",
          untilAborted(answer(server.storage, replica, input, request), signal),
        );
        const result =
          request.operation === "groupsFull" && input.visitor.phone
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

function parseOperation(operation: string, args: unknown, phone: boolean): ParsedOperation {
  if (!isAccountOperation(operation)) throw notFound();
  const misfit = () => badRequest(`the arguments do not fit ${operation}`);
  let asked = args;
  let known: readonly string[] | undefined;
  // Only a phone's thread read says what it holds. The operation itself takes no such argument.
  if (phone && operation === "chat" && typeof args === "object" && args && "known" in args) {
    const { known: held, ...rest } = args;
    known = PhoneThreadKnown.safeParse(held).data;
    if (!known || !("threadId" in rest)) throw misfit();
    asked = rest;
  }
  let knownFiles: PhoneFilesKnown | undefined;
  // Likewise its file list.
  if (phone && operation === "listFiles" && typeof args === "object" && args && "known" in args) {
    const { known: held, ...rest } = args;
    knownFiles = PhoneFilesKnown.safeParse(held).data;
    if (!knownFiles) throw misfit();
    asked = rest;
  }
  const parsed = serverOperationArgsSchemas[operation].safeParse(asked);
  if (!parsed.success) throw misfit();
  return { operation, args: parsed.data, known, knownFiles } as ParsedOperation;
}

async function answer(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  { workspaceId, visitor }: AccountOperationInput,
  request: ParsedOperation,
): Promise<AccountOperationResult> {
  const chats = serverChats(storage, replica, workspaceId);
  const files = () => serverFiles(replica, workspaceId);
  try {
    switch (request.operation) {
      case "listFiles": {
        const list = await serverFileList(storage, replica, workspaceId, () =>
          listFiles(files(), request.args, PLATFORM),
        );
        return visitor.phone && list.ok
          ? filesForPhone(list, request.knownFiles)
          : phoneWire("listFiles", list);
      }
      case "readText":
        return phoneWire("readText", await readText(files(), request.args.path, PLATFORM));
      case "groups":
        return await listGroups(chats);
      case "threads":
        return await listGroupThreads(chats, { group: request.args.group, reader: null });
      case "groupsFull":
        return phoneWire(
          "groupsFull",
          onlyThreads(await listGroupsWithThreads(chats), request.args.threads),
        );
      case "fileChats":
        return phoneWire("fileChats", await listFileChats(chats, request.args.path, PLATFORM));
      case "chat": {
        const read = await readChat(chats, request.args, visitor.phone ? "phone" : "cli");
        if (visitor.phone && read.ok)
          await hideUnpublishedAnswers(storage, replica, read, visitor.signal);
        if ("stream" in read) return phoneWire("chatStream", read);
        if (visitor.phone && read.ok) return threadForPhone(read, request.known);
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
          serverDocuments(storage, replica, workspaceId, (id) => {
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

// The copy can already show its own reply and decision while the relay is still waiting
// for them. Let the outbox show that answer until each part actually publishes.
async function hideUnpublishedAnswers(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  read: Extract<CliResultByVerb["chat"], { ok: true }>,
  signal: AbortSignal,
) {
  const unfinished = storage.listUnfinishedAccountOperations({
    workspaceId: replica.workspaceId,
    incarnation: replica.incarnation,
  });
  if (!unfinished.length) return;
  const threads = new Set(
    "thread" in read ? [read.thread.id] : read.stream.items.map((item) => item.threadId),
  );
  const answers = unfinished.flatMap((record) => {
    const decision = commandStages(record.command)?.find((stage) => stage.role === "decision");
    const { threadId, resolvedByMessageId: id } = decision?.records[0]?.fields ?? {};
    return typeof threadId === "string" && threads.has(threadId) && typeof id === "string"
      ? [{ id, record }]
      : [];
  });
  if (!answers.length) return;
  // A sync can publish an answer before the next publication pass updates its row.
  // Check the receipts without settling operations or waking agents from a read.
  const receipts = await readStages(
    receiptReader(replica, replica.workspace, signal),
    answers.map(({ record }) => record),
  );
  const pending = new Map<string, boolean>();
  for (const { id, record } of answers) {
    const verdict = judgeOperation(storage, record, receipts, null);
    if (verdict.stage !== "saved")
      pending.set(id, verdict.messagePublished || record.messageState === "published");
  }
  if (!pending.size) return;
  const visible = (message: ChatThreadResult["messages"][number]) => {
    if (message.resolvedByMessageId && pending.has(message.resolvedByMessageId)) {
      message.decisionState = "open";
      delete message.resolvedByMessageId;
      delete message.chosenOption;
    }
    return pending.get(message.id) !== false;
  };
  if ("stream" in read) {
    read.stream.items = read.stream.items.filter(({ message, post }) => {
      if (
        post &&
        message.resolvedByMessageId &&
        pending.get(message.resolvedByMessageId) === false
      ) {
        post.replyCount = Math.max(0, post.replyCount - 1);
        delete post.lastReplyAtMs;
      }
      return visible(message);
    });
  } else {
    read.messages = read.messages.filter(visible);
    // The phone uses structured messages. The engine's Markdown includes local decisions.
    read.projection.text = "";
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
 * and an attachment to one is left out.
 */
export function serverChats(
  storage: SyncRelayStorage,
  replica: AutomationReplica,
  workspaceId: string,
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
            pathShown(found.path) ? { kind: "placed", path: found.path } : { kind: "hidden" },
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
        const shown = hints.every(pathShown);
        known.set(objectId, shown ? { kind: "unavailable" } : { kind: "hidden" });
      }
    }
    return known;
  };
  const filtered = withoutSecretFiles(chats, place, adapter);
  return {
    workspaceId,
    store: filtered.store,
    exact: filtered.exact,
    fileObjectId: async (path) => {
      if (!pathShown(path)) return null;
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
    ownerOnlyThreads: async (objectId) => new Set(storage.ownerOnlyThreads(workspaceId, objectId)),
    writable: false,
    provisioned: () => undefined,
    errorDetail: "operation-only",
  };
}

/**
 * The store without the threads and attachments that name a secret file, by their hint or by where `place` puts their
 * object. Direct thread reads have their own checks.
 */
function withoutSecretFiles(
  store: ChatReadStore,
  place: Place,
  adapter: ChatsLiveAdapter,
): { store: ChatReadStore; exact: NonNullable<ChatsHost["exact"]> } {
  const hidden = (
    placed: ReadonlyMap<string, Placement>,
    objectId: string | undefined,
    hint: string | undefined,
  ) => !pathShown(hint) || (objectId !== undefined && placed.get(objectId)?.kind === "hidden");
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
      kept.push(thread);
    }
    for (const thread of kept) listed.add(thread.id);
    return kept;
  };
  const exact: NonNullable<ChatsHost["exact"]> = {
    getThread: async (input) => {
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
      listed.add(found.thread.id);
      const rawChannel = found.channel;
      let channel = null;
      if (rawChannel) {
        const { channelId, ...rest } = rawChannel;
        channel = { ...rest, id: channelId };
      }
      return { ...found, channel };
    },
    getMessage: async (input) => {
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
    // Fast path for visible threads via exact lookup; fall back on miss/hidden.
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
      listThreads: async (input) => await threads(await store.listThreads(input)),
      listThreadsForFile: async (input) => await threads(await store.listThreadsForFile(input)),
      listChannelThreads: async (input) => {
        const summaries = await store.listChannelThreads(input);
        const kept = new Set(await threads(summaries.map((summary) => summary.thread)));
        return summaries.filter((summary) => kept.has(summary.thread));
      },
      listAgentUnreadThreads: async (workspaceId, reader) =>
        await threads(await store.listAgentUnreadThreads(workspaceId, reader)),
      listMessages: async (input) => await messages(await store.listMessages(input)),
      listThreadDecisions: async (workspaceId, threadId) => {
        await admit(workspaceId, threadId);
        return await store.listThreadDecisions(workspaceId, threadId);
      },
      listReactions: async (input) => {
        await admit(input.workspaceId, input.threadId);
        return await store.listReactions(input);
      },
      listGroupStream: async (input) => {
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
  onObjectId?: (objectId: string) => void,
): DocumentsHost {
  const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
  return {
    async read(path) {
      const missing = new PageMissing(path);
      if (!pathShown(path)) throw missing;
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
      return { path, markdown: accepted ?? settledDocumentMarkdown(file.text) };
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
  read: () => Promise<FileListResult>,
): Promise<FileListResult & { settled?: true }> {
  const { holdsWork } = replica;
  const list = await read();
  if (!list.ok || holdsWork) return list;
  const logged = storage.accountFeedFilePaths(workspaceId).filter((file) => pathShown(file.path));
  const pathOf = new Map(logged.map((file) => [file.objectId, file.path]));
  const listed = new Set(list.files.map((file) => file.path));
  return list.files.every((file) => pathOf.get(file.objectId) === file.path) &&
    logged.every((file) => listed.has(file.path))
    ? { ...list, settled: true }
    : list;
}

/**
 * The files in the copy's active version. A hidden file is never listed, and
 * reads as missing without asking the engine. A text file over the desktop's editor limit is refused before its
 * body is fetched.
 */
function serverFiles(replica: AutomationReplica, workspaceId: string): FilesHost {
  const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });
  return {
    async list() {
      const version = await files.getActiveVersion({ workspaceId });
      if (version === null) return [];
      return (await files.listTextFileMetadata({ workspaceId, versionId: version.id }))
        .filter((file) => pathShown(file.path))
        .map(({ path, objectId, contentKind, byteLength }) => ({
          path,
          objectId,
          contentKind,
          byteLength,
        }));
    },
    async readText(path) {
      if (!pathShown(path)) return { kind: "missing" };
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
      return { kind: "text", text: file.text };
    },
    errorDetail: "operation-only",
  };
}
