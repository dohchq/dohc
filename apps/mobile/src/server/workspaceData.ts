import { sameFields } from "../sameFields";
import type { ServerProblemKind } from "@dohc/interface-words/account";
import { PHONE_CHAT_THREADS_MAX } from "@dohc/workspace-contracts/phone-reads";
import { z } from "zod";
import { canvasView } from "../canvas/connected/marker";
import type { AccountState, SignIn } from "./account";
import { accountWorkspace, each, selectOpenWorkspace } from "./api";
import type { CacheRows, SavedView, SavedViewMeta } from "./cacheRows";
import { requestGenerations, ServerError, shownProblem, type ServerClient } from "./client";
import { sleep } from "./deviceFlow";
import { appOperations, PhoneApp } from "./phoneApps";
import { collectionOperations, PhoneCollection } from "./phoneCollections";
import { readDocumentCollections, DocumentCollectionSummary } from "./phoneDocumentCollections";
import { readSketch, SketchReadResult } from "./phoneSketches";
import { nextOrder, readLane, type Turn } from "./readLane";
import {
  cursorCovers,
  earlierCursor,
  floorOf,
  FEED_HOLD_MS,
  isCursor,
  laterCursor,
  markThreadRead,
  readChangedChats,
  readChanges,
  readChats,
  readFileChats,
  readFiles,
  readPage,
  readStream,
  readStreamLanes,
  readThread,
  ChatGroup,
  FileChatsRead,
  LanesOrMissing,
  PageRead,
  StreamOrMissing,
  ThreadOrMissing,
  WorkspaceFile,
  type ChatAttachment,
  type ChatMessage,
  type ChatReaction,
  type ChatThread,
  type FeedAnswer,
  type FeedChanges,
  type GroupStream,
  type MissingChat,
  type Read,
  type StreamItem,
  type StreamLanes,
  withBlocksOf,
} from "./workspaceReads";
import type { SavedList } from "./workspaceList";

// What the phone shows of one workspace, read from the server and kept fresh by the workspace's change feed.
//
// Each screen opens a view: the files, the chats, one chat's stream, one thread, or one page. A view shows what was
// read last while it reads again, so a refresh never blanks the screen. Its reads replace each other, and only the
// latest may land. Everything one store started aborts when it stops: when the person switches workspace, signs out,
// or another sign-in starts. A store that has stopped, or whose sign-in has ended, sets nothing, so a slow answer for
// one workspace can never paint another.
//
// The feed starts from the oldest cursor among the reads the store shows, so it misses no change made after any of
// them. A read that answers an older cursor than the feed's moves the feed back to it, but no further than where the
// feed was when the read started: a change reported before then is in the read's answer. On a change, only the views it
// can touch read again; a view no screen has open is marked stale and reads when one opens it. `replace` drops every
// view no screen has open and reads the open ones again. The feed stops in the background, and backs off on errors up
// to FEED_RETRY_MAX_MS. After FEED_FAILURES_SHOWN failures in a row, or once its wait reaches that cap, the store shows
// the feed's failure, so what's on screen never goes stale without a sign. A feed answer takes it back. Try again, and
// a return from the background, start the feed again at once, counting failures from none.
//
// A 404 from the feed, or from a read whose answer still counts, means the workspace may be gone from this phone:
// hidden from it on another device, no longer the account's, or no longer readable on the server. The store then drops
// its cache, stops, and shows every view as a failed read, and says so through `onGone`, so the account reads its
// workspace list again to decide. Try again on a store that has gone asks, through `reopen`, for a new one. A 503 is
// not this: it's a failed read or feed failure like any other.

export type ReadProblem = ServerProblemKind;

export interface ViewState<T> {
  readonly value: T | null;
  /** A read is on its way. The value it will replace stays shown. */
  readonly loading: boolean;
  /** Why the latest read failed, until one succeeds. */
  readonly problem: ReadProblem | null;
  /** How many reads have failed, so each failure is reported once. */
  readonly failures: number;
  readonly fromCache?: boolean;
  /** When the server gave the value, in ms since the epoch: none for a value from the cache. */
  readonly readAt?: number;
  /** The value may predate a newer change; a fresh read will replace it when observed. */
  readonly stale?: boolean;
}

/** Whether the feed is failing: why, and how many times the store has shown that it is, so each is reported once. */
export interface FeedState {
  readonly problem: ReadProblem | null;
  readonly failures: number;
  /** Whether the server answers: `probing` while a quick feed request checks after a read failed offline. */
  readonly reach: "answering" | "probing" | "offline";
  /** Pauses and stops, which drop the reports held while probing. */
  readonly drops: number;
}

/** What the store last read of the workspace's listings, for telling which views a change can touch. */
export interface Known {
  readonly files: readonly WorkspaceFile[] | null;
  readonly chats: readonly ChatGroup[] | null;
  /** Optional O(1) lookup maps and per-batch change sets built once per listing revision / feed apply. */
  readonly filesByPath?: ReadonlyMap<string, WorkspaceFile>;
  readonly groupsByThread?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Object IDs changed in the feed since `files` was read, or null when conservative full invalidation is required. */
  readonly changedFileIdsSinceFiles?: ReadonlySet<string> | null;
  /** The changes leave `files` as it is, and nothing else calls for reading it again. */
  readonly fileListKept?: boolean;
  readonly changedPagesSet?: ReadonlySet<string>;
  readonly changedChatsSet?: ReadonlySet<string>;
}

export interface View<T> {
  readonly id: string;
  /**
   * A saved or changed value may show, but never counts as current: `fromCache` or `stale` says so until the server
   * answers. A saved one always reads again, and a change during a read withholds its answer for the next.
   */
  readonly mustConfirm?: true;
  /**
   * For a view the change feed can't report every change to: once its last read is this old, it reads again when a
   * screen starts showing it or the app comes back to the front.
   */
  readonly readsAgainMs?: number;
  /** The value cache.db keeps for it. A restored value that fails it, as one an earlier build saved, reads as absent. */
  readonly codec: { safeParse(value: unknown): { success: true; data: T } | { success: false } };
  /** `held` is the value the store has, which a view may ask the server for only the changes to. */
  read(
    client: ServerClient,
    workspaceId: string,
    signal: AbortSignal,
    /** For a read the relay's copy answers. Without one, it goes as a read the person asked for. */
    turn?: Turn,
    held?: T | null,
  ): Promise<
    Omit<Read<T>, "cursor"> & {
      readonly cursor: string | null;
      /** The value may change with no change the feed reports, so the next one that could touch it reads it again. */
      readonly unsettled?: true;
    }
  >;
  /** Whether `changes` can touch what the view shows now, `value`. */
  affectedBy(changes: FeedChanges, known: Known, value: T | null): boolean;
  /** What the view shows after a read, from what it showed before and what the read answered. */
  carry?(previous: T | null, next: T): T;
  shownAs?(value: T | null): string | null;
  /** The messages a value shows, so the outbox can tell which of its saved writes a read now shows. */
  messages?(value: T): readonly ChatMessage[];
  /** The comment thread IDs a value lists, so the outbox can retire saved comment writes. */
  threads?(value: T): readonly string[];
}

/**
 * `next`, keeping each item that equals the one with its key before, and `previous` itself when every item does, in
 * the same order. A read that changed nothing then shows the same value, and one that changed an item shows the rest
 * as they were.
 */
export function keep<T>(
  previous: readonly T[],
  next: readonly T[],
  key: (item: T) => string,
  same: (a: T, b: T) => boolean,
): readonly T[] {
  let all = previous.length === next.length;
  let byKey: Map<string, T> | null = null;
  const kept = next.map((item, index) => {
    const at = previous[index];
    let last: T | undefined = at !== undefined && key(at) === key(item) ? at : undefined;
    if (last === undefined) {
      byKey ??= new Map<string, T>(previous.map((each) => [key(each), each] as const));
      last = byKey.get(key(item));
    }
    if (last === undefined || !same(last, item)) {
      all = false;
      return item;
    }
    if (last !== at) all = false;
    return last;
  });
  return all ? previous : kept;
}

const sameList = <T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean) =>
  a.length === b.length && a.every((item, index) => same(item, b[index]!));
const sameOptionalList = <T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
  same: (x: T, y: T) => boolean,
) => a === b || (a !== undefined && b !== undefined && sameList(a, b, same));
const sameOptionalRecord = <V>(
  a: Readonly<Record<string, V>> | undefined,
  b: Readonly<Record<string, V>> | undefined,
) => a === b || (a !== undefined && b !== undefined && sameFields(a, b));
const equal = <T>(a: T, b: T) => a === b;

const sameFile = (a: WorkspaceFile, b: WorkspaceFile) =>
  a.path === b.path && a.objectId === b.objectId && a.page === b.page;

const sameChatGroup = (a: ChatGroup, b: ChatGroup) =>
  a.id === b.id &&
  a.channelWireId === b.channelWireId &&
  a.name === b.name &&
  a.kind === b.kind &&
  a.type === b.type &&
  a.archived === b.archived &&
  a.fileFolder === b.fileFolder &&
  a.unreadCount === b.unreadCount &&
  sameList(a.threadIds, b.threadIds, equal) &&
  sameOptionalList(a.postThreadIds, b.postThreadIds, equal) &&
  sameOptionalRecord(a.postTitles, b.postTitles) &&
  sameList(a.unreadThreadIds, b.unreadThreadIds, equal) &&
  sameFields(a.unreadByThread, b.unreadByThread) &&
  sameFields(a.messagesByThread, b.messagesByThread);

const filesByPathCache = new WeakMap<
  readonly WorkspaceFile[],
  ReadonlyMap<string, WorkspaceFile>
>();
function filesByPathOf(files: readonly WorkspaceFile[]): ReadonlyMap<string, WorkspaceFile> {
  let map = filesByPathCache.get(files);
  if (!map) {
    const built = new Map<string, WorkspaceFile>();
    for (const file of files) built.set(file.path, file);
    filesByPathCache.set(files, built);
    map = built;
  }
  return map;
}

const groupsByThreadCache = new WeakMap<
  readonly ChatGroup[],
  ReadonlyMap<string, ReadonlySet<string>>
>();
function groupsByThreadOf(chats: readonly ChatGroup[]): ReadonlyMap<string, ReadonlySet<string>> {
  let map = groupsByThreadCache.get(chats);
  if (!map) {
    const built = new Map<string, Set<string>>();
    for (const group of chats) {
      for (const threadId of group.threadIds) {
        let owners = built.get(threadId);
        if (!owners) {
          owners = new Set();
          built.set(threadId, owners);
        }
        owners.add(group.id);
      }
    }
    groupsByThreadCache.set(chats, built);
    map = built;
  }
  return map;
}

const streamThreadsCache = new WeakMap<GroupStream, ReadonlySet<string>>();
function streamThreadsOf(stream: GroupStream): ReadonlySet<string> {
  let set = streamThreadsCache.get(stream);
  if (!set) {
    set = new Set(stream.items.map((item) => item.message.threadId));
    streamThreadsCache.set(stream, set);
  }
  return set;
}

const MAX_TRACKED_FILE_CHANGES = 1024;

const sameAttachment = (a: ChatAttachment, b: ChatAttachment) =>
  a.attachmentId === b.attachmentId && a.objectId === b.objectId && a.pathHint === b.pathHint;

const sameReaction = (a: ChatReaction, b: ChatReaction) =>
  a.emoji === b.emoji &&
  a.authorId === b.authorId &&
  a.authorKind === b.authorKind &&
  a.authorName === b.authorName &&
  a.atMs === b.atMs;

const sameReported = (a: ChatMessage["authorReported"], b: ChatMessage["authorReported"]) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.product === b.product &&
    a.version === b.version &&
    a.model === b.model);

const sameBlocks = (a: ChatThread["blocks"], b: ChatThread["blocks"]) =>
  a?.size === b?.size && sameOptionalList(a?.tags, b?.tags, equal);

const sameMessage = (a: ChatMessage, b: ChatMessage) =>
  a.id === b.id &&
  a.threadId === b.threadId &&
  a.authorKind === b.authorKind &&
  a.authorName === b.authorName &&
  a.authorUserId === b.authorUserId &&
  sameReported(a.authorReported, b.authorReported) &&
  a.body === b.body &&
  a.createdAtMs === b.createdAtMs &&
  a.parentMessageId === b.parentMessageId &&
  a.needsDecision === b.needsDecision &&
  a.decisionState === b.decisionState &&
  a.chosenOption === b.chosenOption &&
  a.resolvedByMessageId === b.resolvedByMessageId &&
  a.deletedAtMs === b.deletedAtMs &&
  sameList(a.options, b.options, equal) &&
  sameList(a.optionDetails, b.optionDetails, equal) &&
  sameList(a.attachments, b.attachments, sameAttachment) &&
  sameList(a.reactions, b.reactions, sameReaction);

const sameItem = (a: StreamItem, b: StreamItem) =>
  a.lane === b.lane &&
  samePosition(a.position ?? null, b.position ?? null) &&
  a.replyCount === b.replyCount &&
  a.lastReplyAtMs === b.lastReplyAtMs &&
  (a.message === b.message || sameMessage(a.message, b.message));

const samePosition = (a: GroupStream["readPosition"], b: GroupStream["readPosition"]) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.createdAtMs === b.createdAtMs &&
    a.lane === b.lane &&
    a.id === b.id);

const WidgetName = z.object({
  kind: z.enum(["page", "sketch", "file", "app", "list"]),
  name: z.string(),
});
export type WidgetNames = Readonly<Record<string, z.output<typeof WidgetName>>>;

export const views = {
  canvas: canvasView,
  files: {
    // Renamed from "files", whose saved rows never said whether the server had settled them.
    id: "fileList",
    codec: z.array(WorkspaceFile),
    read: readFiles,
    carry: (previous, next) =>
      previous === null
        ? next
        : withBlocksOf(
            next,
            keep(previous, next, (file) => file.path, sameFile),
          ),
    affectedBy: (changes, known) => changes.files !== undefined && !known.fileListKept,
  } satisfies View<readonly WorkspaceFile[]>,
  chats: {
    id: "chats",
    codec: z.array(ChatGroup),
    read: readChats,
    carry: (previous, next) =>
      previous === null ? next : keep(previous, next, (group) => group.id, sameChatGroup),
    affectedBy: (changes) => changes.chats !== undefined,
  } satisfies View<readonly ChatGroup[]>,
  apps: {
    id: "apps",
    codec: z.array(PhoneApp),
    read: (client, workspaceId, signal) =>
      appOperations(client, workspaceId, signal)
        .list()
        .then((value) => ({ value, cursor: null })),
    affectedBy: () => false,
  } satisfies View<readonly PhoneApp[]>,
  collections: {
    id: "collections",
    codec: z.array(PhoneCollection),
    read: (client, workspaceId, signal) =>
      collectionOperations(client, workspaceId, signal)
        .list()
        .then((value) => ({ value, cursor: null })),
    // The list shows a Collection whose dataset.json is on main, so a file change can add one or take one away. A
    // rename, an archive or a restore changes no file, so no feed reports it: the list reads again as a screen starts
    // showing it or the app comes back to the front, and as Home and a Collection's chat chip show (checkCollections),
    // each at most this often.
    readsAgainMs: 30_000,
    affectedBy: (changes) => changes.files !== undefined,
  } satisfies View<readonly PhoneCollection[]>,
  documentCollections: {
    id: "documentCollections",
    codec: z.array(DocumentCollectionSummary),
    read: readDocumentCollections,
    affectedBy: (changes) => changes.files !== undefined,
  } satisfies View<readonly DocumentCollectionSummary[]>,

  /**
   * What the canvas last called each placed file, list and app, by its opaque reference, so a saved canvas has names
   * before the server answers. For display only: opening one asks the server what it is now. The canvas saves it.
   */
  widgetNames: {
    id: "widgetNames",
    codec: z.record(z.string(), WidgetName),
    read: () => Promise.reject(new ServerError("cancelled")),
    affectedBy: () => false,
  } satisfies View<WidgetNames>,

  /**
   * The latest change this person has seen on each placed file, by its opaque reference. Losing it only starts the
   * comparison again. The canvas saves it. The first ones could name a save the file never took, so these start afresh.
   */
  widgetsSeen: {
    id: "widgetsSeen2",
    codec: z.record(z.string(), z.string()),
    read: () => Promise.reject(new ServerError("cancelled")),
    affectedBy: () => false,
  } satisfies View<Readonly<Record<string, string>>>,

  /** A chat's stream: a change to one of its threads, or to a thread the store can't place in a chat yet. */
  stream(groupId: string): View<GroupStream | MissingChat> {
    return {
      id: `stream:${groupId}`,
      codec: StreamOrMissing.refine(
        (value) => value.kind === "missing" || value.groupId === groupId,
      ),
      read: (client, workspaceId, signal, turn) =>
        readStream(client, workspaceId, groupId, signal, turn),
      carry(previous, next) {
        if (next.kind === "missing") return previous?.kind === "missing" ? previous : next;
        if (previous?.kind !== "stream") return next;
        const items = keep(previous.items, next.items, (item) => item.message.id, sameItem);
        return items === previous.items &&
          previous.name === next.name &&
          previous.groupKind === next.groupKind &&
          samePosition(previous.readPosition, next.readPosition)
          ? previous
          : { ...next, items };
      },
      messages: (value) => (value.kind === "stream" ? value.items.map((item) => item.message) : []),
      affectedBy(changes, known, value) {
        if (changes.chats === undefined) return false;
        if (changes.chats.length === 0 || known.chats === null) return true;
        const groupsByThread = known.groupsByThread ?? groupsByThreadOf(known.chats);
        let streamThreads: ReadonlySet<string> | null = null;
        for (const threadId of changes.chats) {
          const owners = groupsByThread.get(threadId);
          if (owners === undefined || owners.size === 0 || owners.has(groupId)) return true;
          if (value?.kind === "stream") {
            streamThreads ??= streamThreadsOf(value);
            if (streamThreads.has(threadId)) return true;
          }
        }
        return false;
      },
    };
  },

  /**
   * Which writes a chat's stream takes. A change to one of its threads, or to a thread
   * the store can't place in a chat yet, reads it again, since that's where a chat's own changes show.
   */
  lanes(groupId: string): View<StreamLanes | MissingChat> {
    return {
      id: `lanes:${groupId}`,
      codec: LanesOrMissing,
      read: (client, workspaceId, signal, turn) =>
        readStreamLanes(client, workspaceId, groupId, signal, turn),
      affectedBy(changes, known) {
        if (changes.chats === undefined) return false;
        if (changes.chats.length === 0 || known.chats === null) return true;
        const groupsByThread = known.groupsByThread ?? groupsByThreadOf(known.chats);
        for (const threadId of changes.chats) {
          const owners = groupsByThread.get(threadId);
          if (owners === undefined || owners.size === 0 || owners.has(groupId)) return true;
        }
        return false;
      },
    };
  },

  thread(threadId: string): View<ChatThread | MissingChat> {
    return {
      id: `thread:${threadId}`,
      codec: ThreadOrMissing,
      read: (client, workspaceId, signal, turn, held) =>
        readThread(client, workspaceId, threadId, signal, turn, held),
      carry(previous, next) {
        if (next.kind === "missing") return previous?.kind === "missing" ? previous : next;
        if (previous?.kind !== "thread") return next;
        const messages = keep(previous.messages, next.messages, (each) => each.id, sameMessage);
        return messages === previous.messages &&
          previous.id === next.id &&
          previous.title === next.title &&
          sameBlocks(previous.blocks, next.blocks)
          ? previous
          : { ...next, messages };
      },
      messages: (value) => (value.kind === "thread" ? value.messages : []),
      affectedBy: (changes, known) =>
        changes.chats !== undefined &&
        (changes.chats.length === 0 ||
          (known.changedChatsSet
            ? known.changedChatsSet.has(threadId)
            : changes.chats.includes(threadId))),
    };
  },

  fileChats(path: string): View<FileChatsRead> {
    return {
      id: `fileChats:${path}`,
      // It says which comments only the owner reads, which any change can end.
      mustConfirm: true,
      codec: FileChatsRead,
      read: (client, workspaceId, signal, turn) =>
        readFileChats(client, workspaceId, path, signal, turn),
      threads: (value) => value.threads.map((thread) => thread.id),
      affectedBy(changes, known, value) {
        if (changes.chats !== undefined) return true;
        if (changes.files === undefined) return false;
        const changedSince = known.changedFileIdsSinceFiles;
        const file =
          known.files === null
            ? undefined
            : (known.filesByPath ?? filesByPathOf(known.files)).get(path);
        if (
          changes.files.length === 0 ||
          !changedSince ||
          !file ||
          (value !== null && value.fileObjectId !== file.objectId)
        )
          return true;
        return changedSince.has(file.objectId);
      },
    };
  },

  /**
   * A page: a change to the object at its path, or to any file while the store doesn't know which object that is. A
   * page that goes keeps the last text this store read of it.
   */
  page(path: string): View<PageRead> {
    return {
      id: `page:${path}`,
      codec: PageRead,
      read: (client, workspaceId, signal, turn) =>
        readPage(client, workspaceId, path, signal, turn),
      carry(previous, next) {
        if (next.kind !== "missing") return next;
        const last =
          previous?.kind === "page"
            ? previous.markdown
            : previous?.kind === "missing"
              ? previous.last
              : undefined;
        return last === undefined ? next : { kind: "missing", last };
      },
      shownAs(value) {
        if (value === null) return null;
        const text =
          value.kind === "page"
            ? value.markdown
            : value.kind === "missing"
              ? value.last
              : undefined;
        return text ?? `\u0000${value.kind}`;
      },
      // Narrow file-change invalidation using the set of object IDs changed since `views.files` was read; any
      // path-takeover is also reconciled when `views.files` reloads. Fall back to conservative full invalidation when
      // listing ownership or changed IDs are uncertain.
      affectedBy(changes, known, value) {
        if (changes.files === undefined && changes.pages === undefined) return false;
        const file =
          known.files === null
            ? undefined
            : (known.filesByPath ?? filesByPathOf(known.files)).get(path);
        if (changes.files !== undefined) {
          const changedSince = known.changedFileIdsSinceFiles;
          if (
            changes.files.length === 0 ||
            !changedSince ||
            !file ||
            !file.page ||
            (value !== null &&
              (value.kind !== "page" ||
                (value.objectId !== undefined && value.objectId !== file.objectId)))
          )
            return true;
          if (changedSince.has(file.objectId)) return true;
        }
        if (changes.pages !== undefined) {
          if (changes.pages.length === 0) return true;
          const loadedObjectId = value?.kind === "page" ? value.objectId : undefined;
          const pagesSet = known.changedPagesSet;
          const has = (id: string) => (pagesSet ? pagesSet.has(id) : changes.pages!.includes(id));
          if (loadedObjectId !== undefined) {
            if (has(loadedObjectId) || (file?.objectId !== undefined && has(file.objectId)))
              return true;
          } else {
            // Unloaded or non-page value: file.objectId is only trustworthy when views.files
            // is tracked and this file's objectId has not changed since that listing.
            const changedSince = known.changedFileIdsSinceFiles;
            if (!changedSince || !file || !file.page || changedSince.has(file.objectId))
              return true;
            if (has(file.objectId)) return true;
          }
        }
        return false;
      },
    };
  },

  sketch(path: string): View<SketchReadResult> {
    return {
      id: `sketch:${path}`,
      codec: SketchReadResult,
      read: (client, workspaceId, signal, turn) =>
        readSketch(client, workspaceId, path, signal, turn),
      affectedBy(changes, known, value) {
        if (changes.files === undefined) return false;
        const changedSince = known.changedFileIdsSinceFiles;
        const file =
          known.files === null
            ? undefined
            : (known.filesByPath ?? filesByPathOf(known.files)).get(path);
        if (
          changes.files.length === 0 ||
          !changedSince ||
          !file ||
          (value !== null && (value.kind !== "sketch" || value.objectId !== file.objectId))
        )
          return true;
        return changedSince.has(file.objectId);
      },
    };
  },
};

/** The view a saved view's id names, or null for an id this build doesn't know. */
export function viewOf(id: string): View<unknown> | null {
  if (id === views.files.id) return views.files;
  if (id === views.chats.id) return views.chats;
  if (id === views.apps.id) return views.apps;
  if (id === views.collections.id) return views.collections;
  if (id === views.documentCollections.id) return views.documentCollections;
  if (id === views.widgetNames.id) return views.widgetNames;
  if (id === views.widgetsSeen.id) return views.widgetsSeen;
  const [kind, ...rest] = id.split(":");
  const key = rest.join(":");
  if (key === "") return null;
  if (kind === "stream") return views.stream(key);
  if (kind === "lanes") return views.lanes(key);
  if (kind === "thread") return views.thread(key);
  if (kind === "fileChats") return views.fileChats(key);
  if (kind === "page") return views.page(key);
  if (kind === "sketch") return views.sketch(key);
  if (kind === "canvas") return views.canvas(rest[0]!, rest.slice(1).join(":"));
  return null;
}

export interface Cached {
  readonly view: View<unknown>;
  readonly value: unknown;
  readonly cursor: string | null;
  /** A change the feed reported may have touched it since. */
  readonly stale: boolean;
  readonly prefetched?: boolean;
}

export type LazyCached = Omit<Cached, "value">;

/**
 * Views read for each server, account and workspace, in memory and, given `files`, in cache.db (cacheRows.ts), with
 * each account's workspace list there too. It empties whenever the sign-in changes or ends, deleting cache.db. Each
 * change is saved soon after; dropping a scope deletes its row. The workspaces' pictures (pictureFiles.ts) are deleted
 * with it.
 */
export interface ReadCache {
  entries(scope: string): readonly Cached[];
  lazyEntries(scope: string): readonly LazyCached[];
  /** Whether `viewId` still has lazy metadata tracked on disk for `scope`. */
  hasLazy(scope: string, viewId: string): boolean;
  /** The scope's persisted/in-memory feed watermark, or null when none is safe to use. */
  watermark(scope: string): string | null;
  /** Updates the scope's feed watermark atomically with any queued cache invalidations/saves. */
  setWatermark(scope: string, cursor: string): void;
  get(scope: string, viewId: string): Cached | undefined;
  set(scope: string, cached: Cached): void;
  /** Marks a view (in memory or still resting on disk) stale and queues a lightweight stale update. */
  markStale(scope: string, viewId: string): void;
  /** Hydrates one non-listing view from disk by primary key, returning null if absent or overtaken. */
  hydrate(scope: string, viewId: string): Promise<Cached | null> | null;
  drop(scope: string): void;
  clear(): void;
  /**
   * Reads the scope's listing views (and metadata for non-listing views) into memory, unless a drop or clear
   * overtakes the read. Null when there is nothing to read: the scope already has views in memory, which are newer,
   * or the cache keeps nothing on disk.
   */
  restore(scope: string): Promise<void> | null;
  preload(signIn: Pick<SignIn, "origin" | "userId">): void;
  /** The sign-in's saved workspace list, or null when the cache keeps nothing on disk. */
  savedList(signIn: Pick<SignIn, "origin" | "userId">): SavedList | null;
  /** Saves now what waits to be saved, as when the app goes to the background. */
  flush(): void;
  /**
   * Empties the cache each time the account's sign-in changes: sign-out, a 401, or a new sign-in. The saved sign-in
   * read at launch, or on Try again after it couldn't be read, keeps it, and a read that finds none empties it.
   */
  follow(account: {
    state(): AccountState;
    subscribe(listener: () => void): () => void;
  }): () => void;
}

/** Files kept by the cache's scopes, which go when it drops them (pictureFiles.ts). */
interface ScopedFiles {
  drop(scope: string): void;
  keep(scopes: ReadonlySet<string>): void;
  clear(): void;
  flush(): void;
}

export const cacheScope = (signIn: Pick<SignIn, "origin" | "userId">, workspaceId: string) =>
  JSON.stringify([signIn.origin, signIn.userId, workspaceId]);

const listScope = (signIn: Pick<SignIn, "origin" | "userId">) =>
  JSON.stringify([signIn.origin, signIn.userId]);

const choiceScope = (signIn: Pick<SignIn, "origin" | "userId">) =>
  JSON.stringify([signIn.origin, signIn.userId, "chosen"]);

export function createReadCache(files?: CacheRows, pictures?: ScopedFiles): ReadCache {
  const scopes = new Map<string, Map<string, Cached>>();
  const lazyScopes = new Map<string, Map<string, LazyCached>>();
  const watermarks = new Map<string, string>();
  /** Scopes whose full disk state is tracked in memory (restored cleanly or freshly dropped), safe to persist watermarks. */
  const watermarkEligible = new Set<string>();
  const dirtyViews = new Map<string, Set<string>>();
  const dirtyStale = new Map<string, Set<string>>();
  const dirtyWatermark = new Map<string, string | null>();
  const hydrating = new Map<string, Promise<Cached | null>>();
  // A drop moves its scope's generation on, and a clear every scope's, so a restore that a delete overtakes adds nothing.
  let epoch = 0;
  const drops = new Map<string, number>();
  const generation = (scope: string) => `${epoch}.${drops.get(scope) ?? 0}`;
  // One restore per scope at a time: a second store for the scope waits on the first, so the scope stays tracked until
  // the only read of its file settles, and a list that drops it meanwhile moves its generation on.
  const restoring = new Map<string, Promise<void>>();
  const preloads = new Map<string, { readonly epoch: number; readonly read: Promise<unknown> }>();
  function forget(scope: string) {
    drops.set(scope, (drops.get(scope) ?? 0) + 1);
    scopes.delete(scope);
    lazyScopes.delete(scope);
    watermarks.delete(scope);
    watermarkEligible.delete(scope);
    dirtyViews.delete(scope);
    dirtyStale.delete(scope);
    dirtyWatermark.delete(scope);
  }
  const queueStaleId = (scope: string, viewId: string) => {
    let staleSet = dirtyStale.get(scope);
    if (!staleSet) {
      staleSet = new Set();
      dirtyStale.set(scope, staleSet);
    }
    staleSet.add(viewId);
  };

  const toSaved = (cached: Cached): SavedView => ({
    id: cached.view.id,
    value: cached.value,
    cursor: cached.cursor,
    stale: cached.stale,
    prefetched: cached.prefetched,
  });
  const scheduleDirty = (scope: string) => {
    if (!files) return;
    const expected = generation(scope);
    files.write(scope, () => {
      if (generation(scope) !== expected) return { views: [] };
      const ids = dirtyViews.get(scope);
      const staleSet = dirtyStale.get(scope);
      const hasWatermark = dirtyWatermark.has(scope);
      const watermarkValue = hasWatermark ? dirtyWatermark.get(scope) : undefined;
      dirtyViews.delete(scope);
      dirtyStale.delete(scope);
      dirtyWatermark.delete(scope);
      const map = scopes.get(scope);
      const viewsList: SavedView[] = [];
      const drainedViewIds: string[] = [];
      if (ids && map) {
        for (const id of ids) {
          const item = map.get(id);
          if (item) {
            viewsList.push(toSaved(item));
            drainedViewIds.push(id);
          }
        }
      }
      const staleIds = staleSet ? [...staleSet].filter((id) => !ids?.has(id)) : [];
      const watermark =
        watermarkValue === null
          ? null
          : watermarkValue !== undefined && watermarkEligible.has(scope)
            ? watermarkValue
            : undefined;
      const onRollback = () => {
        if (generation(scope) !== expected) return;
        const currentViews = scopes.get(scope);
        const currentLazy = lazyScopes.get(scope);
        if (drainedViewIds.length > 0 && currentViews) {
          let restoredViews = dirtyViews.get(scope);
          if (!restoredViews) {
            restoredViews = new Set();
            dirtyViews.set(scope, restoredViews);
          }
          const currentStale = dirtyStale.get(scope);
          for (const id of drainedViewIds) {
            if (currentViews.has(id)) {
              restoredViews.add(id);
              currentStale?.delete(id);
            }
          }
        }
        if (staleIds.length > 0) {
          const currentDirtyViews = dirtyViews.get(scope);
          for (const id of staleIds) {
            if (currentDirtyViews?.has(id)) continue;
            const loaded = currentViews?.get(id);
            const lazy = currentLazy?.get(id);
            if ((loaded && !loaded.stale) || (lazy && !lazy.stale)) continue;
            queueStaleId(scope, id);
          }
        }
        if (watermark !== undefined && !dirtyWatermark.has(scope)) {
          dirtyWatermark.set(scope, watermark);
        }
      };
      return {
        views: viewsList,
        staleIds,
        ...(watermark !== undefined ? { watermark } : {}),
        onRollback,
      };
    });
  };
  const cache: ReadCache = {
    entries: (scope) => [...(scopes.get(scope)?.values() ?? [])],
    lazyEntries: (scope) => [...(lazyScopes.get(scope)?.values() ?? [])],
    hasLazy: (scope, viewId) => lazyScopes.get(scope)?.has(viewId) ?? false,
    watermark: (scope) => watermarks.get(scope) ?? null,
    setWatermark(scope, nextCursor) {
      if (files && !watermarkEligible.has(scope)) return;
      const hasViews = (scopes.get(scope)?.size ?? 0) > 0 || (lazyScopes.get(scope)?.size ?? 0) > 0;
      if (!hasViews) return;
      if (watermarks.get(scope) === nextCursor) return;
      watermarks.set(scope, nextCursor);
      dirtyWatermark.set(scope, nextCursor);
      scheduleDirty(scope);
    },
    get: (scope, viewId) => scopes.get(scope)?.get(viewId),
    set(scope, cached) {
      const viewsMap = scopes.get(scope) ?? new Map<string, Cached>();
      scopes.set(scope, viewsMap);
      viewsMap.delete(cached.view.id);
      viewsMap.set(cached.view.id, cached);
      lazyScopes.get(scope)?.delete(cached.view.id);
      dirtyStale.get(scope)?.delete(cached.view.id);
      let dirty = dirtyViews.get(scope);
      if (!dirty) {
        dirty = new Set();
        dirtyViews.set(scope, dirty);
      }
      dirty.delete(cached.view.id);
      dirty.add(cached.view.id);
      scheduleDirty(scope);
    },
    markStale(scope, viewId) {
      const existing = scopes.get(scope)?.get(viewId);
      if (existing) {
        if (existing.stale) return;
        scopes.get(scope)!.set(viewId, { ...existing, stale: true });
        // Keep pending fresh bodies in dirtyViews so they upsert with stale = 1; already-persisted bodies need only
        // a lightweight SQLite stale-flag update without re-serializing or rewriting the JSON body.
        if (!dirtyViews.get(scope)?.has(viewId)) queueStaleId(scope, viewId);
        scheduleDirty(scope);
        return;
      }
      const lazyMap = lazyScopes.get(scope);
      const meta = lazyMap?.get(viewId);
      if (!meta || meta.stale) return;
      lazyMap!.set(viewId, { ...meta, stale: true });
      queueStaleId(scope, viewId);
      scheduleDirty(scope);
    },
    hydrate(scope, viewId) {
      if (!files || scopes.get(scope)?.has(viewId)) return null;
      const meta = lazyScopes.get(scope)?.get(viewId);
      if (!meta) return null;
      const key = `${scope}\0${viewId}`;
      const pending = hydrating.get(key);
      if (pending) return pending;
      const expected = generation(scope);
      const done = files.readViewChecked(scope, viewId).then((res) => {
        hydrating.delete(key);
        if (generation(scope) !== expected) return null;
        const currentLoaded = scopes.get(scope)?.get(viewId);
        if (currentLoaded) return currentLoaded;
        const latestMeta = lazyScopes.get(scope)?.get(viewId);
        if (!latestMeta) return null;
        if (res.status === "error") {
          // Preserve lazy metadata on transient SQLite read failures so disk rows stay tracked for invalidation.
          return null;
        }
        if (res.status !== "found") {
          lazyScopes.get(scope)?.delete(viewId);
          return null;
        }
        const found = res.view;
        const view = viewOf(found.id);
        const checked = view?.codec.safeParse(found.value);
        if (!view || !checked?.success || (found.cursor !== null && !isCursor(found.cursor))) {
          lazyScopes.get(scope)?.delete(viewId);
          if (!found.stale) queueStaleId(scope, viewId);
          return null;
        }
        const hydrated: Cached = {
          view,
          value: checked.data,
          cursor: found.cursor,
          // Honor any feed invalidation that landed while SQLite read this row.
          stale: found.stale || latestMeta.stale,
          prefetched: latestMeta.prefetched ?? found.prefetched,
        };
        lazyScopes.get(scope)?.delete(viewId);
        const viewsMap = scopes.get(scope) ?? new Map<string, Cached>();
        scopes.set(scope, viewsMap);
        viewsMap.set(view.id, hydrated);
        return hydrated;
      });
      hydrating.set(key, done);
      return done;
    },
    drop(scope) {
      pictures?.drop(scope);
      forget(scope);
      if (!files) return;
      const expected = generation(scope);
      watermarkEligible.add(scope);
      void files.remove(scope).then((ok) => {
        if (ok === false && generation(scope) === expected) {
          watermarkEligible.delete(scope);
          watermarks.delete(scope);
          dirtyWatermark.delete(scope);
        }
      });
    },
    clear() {
      pictures?.clear();
      epoch += 1;
      scopes.clear();
      lazyScopes.clear();
      watermarks.clear();
      watermarkEligible.clear();
      dirtyViews.clear();
      dirtyStale.clear();
      dirtyWatermark.clear();
      preloads.clear();
      void files?.removeAll();
    },
    restore(scope) {
      if (!files || scopes.has(scope) || lazyScopes.has(scope)) return null;
      const pending = restoring.get(scope);
      if (pending) return pending;
      const expected = generation(scope);
      const rejectedIds: string[] = [];
      const takeMeta = (items: readonly SavedViewMeta[]) => {
        const lazy = new Map<string, LazyCached>();
        for (const item of items) {
          const view = viewOf(item.id);
          if (view && (item.cursor === null || isCursor(item.cursor)))
            lazy.set(view.id, {
              view,
              cursor: item.cursor,
              stale: item.stale,
              prefetched: item.prefetched,
            });
          else if (!item.stale) rejectedIds.push(item.id);
        }
        return lazy;
      };
      const done = files
        .readListings(scope)
        .catch(() => ({ views: [], lazy: [], watermark: null, ok: false }))
        .then(({ views: found, lazy: lazyFound, watermark: savedWatermark, ok }) => {
          restoring.delete(scope);
          // A delete since the read began wins.
          if (generation(scope) !== expected) return;
          // If the read failed transiently or views entered memory before restore finished, disk may hold untracked
          // rows: refuse watermark persistence and delete any persisted watermark on disk.
          if (ok === false || scopes.has(scope) || lazyScopes.has(scope)) {
            watermarkEligible.delete(scope);
            watermarks.delete(scope);
            if (scopes.has(scope) || lazyScopes.has(scope)) {
              dirtyWatermark.set(scope, null);
              scheduleDirty(scope);
            }
            return;
          }
          const viewsMap = new Map<string, Cached>();
          for (const item of found) {
            const view = viewOf(item.id);
            const checked = view?.codec.safeParse(item.value);
            if (view && checked?.success && (item.cursor === null || isCursor(item.cursor)))
              viewsMap.set(view.id, {
                view,
                value: checked.data,
                cursor: item.cursor,
                stale: item.stale,
                prefetched: item.prefetched,
              });
            else if (!item.stale) rejectedIds.push(item.id);
          }
          const lazyMap = takeMeta(lazyFound);
          if (viewsMap.size > 0) scopes.set(scope, viewsMap);
          if (lazyMap.size > 0) lazyScopes.set(scope, lazyMap);
          watermarkEligible.add(scope);
          if (
            savedWatermark &&
            isCursor(savedWatermark) &&
            (viewsMap.size > 0 || lazyMap.size > 0)
          ) {
            watermarks.set(scope, savedWatermark);
          }
          for (const id of rejectedIds) queueStaleId(scope, id);
        });
      restoring.set(scope, done);
      return done;
    },
    preload(signIn) {
      if (!files) return;
      const expected = epoch;
      const listKey = listScope(signIn);
      const choiceKey = choiceScope(signIn);
      const listRead = files.readList(listKey);
      const choiceRead = files.readList(choiceKey);
      preloads.set(listKey, { epoch: expected, read: listRead });
      preloads.set(choiceKey, { epoch: expected, read: choiceRead });
      void Promise.all([listRead, choiceRead])
        .then(([foundList, foundChoice]) => {
          if (epoch !== expected) return;
          const workspaces = each(foundList, accountWorkspace);
          if (!workspaces) return;
          const chosen = typeof foundChoice === "string" ? foundChoice : null;
          const selected = selectOpenWorkspace(workspaces, chosen);
          if (selected) void cache.restore(cacheScope(signIn, selected.workspaceId));
        })
        .catch(() => undefined);
    },
    savedList(signIn) {
      if (!files) return null;
      const scope = listScope(signIn);
      const readList = (key: string) => {
        const early = preloads.get(key);
        preloads.delete(key);
        return early?.epoch === epoch ? early.read : files.readList(key);
      };
      return {
        load() {
          const expected = epoch;
          return readList(scope).then((found) =>
            epoch === expected ? each(found, accountWorkspace) : null,
          );
        },
        // The list from the server, or one this phone changed, decides which workspaces the cache keeps: only those the
        // phone can open.
        listed(workspaces) {
          const saved = files.writeList(scope, workspaces);
          const kept = new Set(
            workspaces
              .filter((entry) => entry.showOnPhone && entry.canOpen)
              .map((entry) => cacheScope(signIn, entry.workspaceId)),
          );
          for (const known of new Set([
            ...scopes.keys(),
            ...lazyScopes.keys(),
            ...watermarks.keys(),
            ...restoring.keys(),
          ]))
            if (!kept.has(known)) forget(known);
          void files.keep([...kept]);
          pictures?.keep(kept);
          return saved;
        },
        loadChosen() {
          const expected = epoch;
          return readList(choiceScope(signIn)).then((found) =>
            epoch === expected && typeof found === "string" ? found : null,
          );
        },
        chose: (workspaceId) => void files.writeList(choiceScope(signIn), workspaceId),
      };
    },
    flush() {
      pictures?.flush();
      void files?.flush();
    },
    follow(account) {
      const signInOf = (state: AccountState) =>
        state.status === "signed-in" ? state.signIn : null;
      let serving = account.state();
      return account.subscribe(() => {
        const last = serving;
        const next = account.state();
        serving = next;
        if (last.status === "loading" || last.status === "unreadable") {
          if (next.status === "signed-out") cache.clear();
          return;
        }
        if (signInOf(next) !== signInOf(last)) cache.clear();
      });
    },
  };
  return cache;
}

export function cachedList<T>(
  cache: ReadCache,
  signIn: Pick<SignIn, "origin" | "userId">,
  workspaceId: string,
  view: View<T>,
) {
  const scope = cacheScope(signIn, workspaceId);
  return {
    // The view's codec checked a restored value, and `save` takes only a T.
    value: () => (cache.get(scope, view.id)?.value as T | undefined) ?? null,
    restored: cache.restore(scope) ?? Promise.resolve(),
    save: (value: T) => cache.set(scope, { view, value, cursor: null, stale: false }),
  };
}

export interface WorkspaceData {
  readonly workspaceId: string;
  /** False once the store has stopped, as when the workspace opens afresh: answers for it no longer count. */
  isOpen(): boolean;
  /** This store's number, different for each one made, so a screen can start afresh with a new store. */
  readonly instance: number;
  state<T>(view: View<T>): ViewState<T>;
  /** Opens the view while any listener stays: it reads unless it already shows a fresh value. */
  subscribe(view: View<unknown>, listener: () => void): () => void;
  /** Reads the view now, as a screen about to open it would, unless it shows a fresh value or a read is on its way. */
  prefetch(view: View<unknown>): void;
  /** Reads views in the background on the sign-in's polite read-ahead lane, yielding to any tap. */
  prefetchAhead(views: readonly View<unknown>[]): void;
  prefetchPages(paths: readonly string[], bucket?: string): void;
  retry(view: View<unknown>): void;
  /**
   * Reads the view now, in place of any read on its way, as a pull to refresh asks. Settles once this read answers,
   * whatever a later read does. If a later read replaces it during a wait after a busy answer, it settles with that
   * one. After a write, pass `invalidate` to keep the old value marked stale until a read succeeds.
   */
  refresh(view: View<unknown>, options?: { invalidate: true }): Promise<void>;
  /**
   * Until the returned release, the page's text also arrives over its live connection, so changes that only wrote
   * content read it at most every LIVE_READ_MS. Any other change, and every other call, still reads at once. The release
   * reads it once if it is behind, whether or not a screen still shows it, and `pause` does too.
   */
  holdLive(view: View<PageRead>): () => void;
  /**
   * Until the returned release, a change the feed reports only marks the view stale: a write is under way, and its
   * answer may say what the read would. The release reads the view if nothing has brought it up to date by then. Every
   * other read still starts at once.
   */
  holdFeedReads(view: View<unknown>): () => void;
  /** Marks a view stale (or drops it) and reads it again if a screen is subscribed. */
  invalidate(view: View<unknown>, drop?: boolean): void;
  /** Keeps a value a screen learned outside a view's read. It goes whenever the store's reads do. */
  save<T>(view: View<T>, value: T): void;
  feed(): FeedState;
  subscribeFeed(listener: () => void): () => void;
  /**
   * Tells the listener what each feed answer says changed, once the store has applied it, for a screen whose reads are
   * not a view, and the cursor it brings the feed to. Null when the server can't say, and every open view reads again.
   */
  subscribeChanges(listener: (changed: FeedChanges | null, cursor: string) => void): () => void;
  /** Starts the feed again at once, with its backoff from the start. */
  retryFeed(): void;
  /** Reads again each open view whose read failed, and starts the feed again if it is failing. */
  retryFailed(): void;
  /** Another store's read failed offline: probe as for a view's. Says whether the store now probes or is offline. */
  suspect(): boolean;
  /** Starts the feed, or starts it again after `pause`. */
  resume(): void;
  /** Stops the feed until `resume`, as when the app goes to the background. */
  pause(): void;
  /** Ends everything this store started. */
  stop(): void;
  /**
   * Marks the account's place in a thread at a message a screen shows. A mark the server took, or one on its way, is
   * not sent again; one that failed, including the server's "Couldn't send", says nothing, and the next showing sends
   * it again. A 404 that still counts means the workspace may be gone, as for a read. Resolves once the mark settles,
   * at once for one it doesn't send; it never rejects. Marks go one at a time, after the reads that wait, and still go
   * once their screen closes. One that waited MARK_WAITS_MS fails unsent.
   *
   * `clears`: the message is the thread's newest, from a screen the server has answered. The chats view then shows
   * the thread's unread count gone at once, once per mark. Once the server takes the mark, a chats read corrects it;
   * that read's answer or failure ends it. A failed mark shows the count again.
   */
  markRead(
    threadId: string,
    messageId: string,
    clears: boolean,
    shown?: readonly string[],
  ): Promise<void>;
}

export const FEED_RETRY_MS = 1000;
export const FEED_RETRY_MAX_MS = 30_000;
export const FEED_FAILURES_SHOWN = 3;
/**
 * A busy server (5xx) often answers a moment later. An open view's read that fails busy reads again after each of these
 * waits, still loading: all of them while the relay says `server_busy`, as it does while it opens its copy of a
 * workspace, and the first BUSY_RETRIES after any other 5xx. The view shows the failure, and Try again, once no wait is
 * left or a read fails another way. A tap on Try again, a screen that opens a view no other screen shows, or a return
 * to the app ends a wait, and the read goes at once. A 429 names its own wait, so it shows at once.
 */
export const BUSY_WAITS_MS = [1000, 3000, 6000, 6000];
export const BUSY_RETRIES = 2;
/** The shortest time between the background reads of a page while it is live. */
export const LIVE_READ_MS = 5000;
/**
 * The longest a read mark waits to be sent. A mark reads what arrived in its thread meanwhile too, so one held up by a
 * slow server or a locked phone is dropped, and the thread's next showing marks it.
 */
export const MARK_WAITS_MS = 25_000;
export const PREFETCH_MAX = 10;
export const PROBE_TIMEOUT_MS = 3000;
export const SLOW_PROBE_TIMEOUT_MS = 7000;

let instances = 0;

interface Entry {
  readonly view: View<unknown>;
  /** When a screen last started showing it or a person asked for it, or 0. The newest reads first. */
  order: number;
  /** Its last screen closed since its latest read started, and nothing has asked for it again. */
  left?: boolean;
  /** How many callers of `refresh` wait for its read. */
  awaited?: number;
  state: ViewState<unknown>;
  readonly listeners: Set<() => void>;
  stale: boolean;
  /** The cursor of the latest value held for this view, or null when absent or cursorless. */
  cursor: string | null;
  prefetched?: boolean;
  /** True while this view's body rests on disk in cache.db and has not yet been hydrated into memory. */
  onDisk?: boolean;
  /** Non-zero generation while a lazy disk hydration read is in flight. */
  hydrating?: number | false;
  ahead?: { promote(): boolean } | null;
  readonly reads: ReturnType<typeof requestGenerations>;
  /** The latest screen or feed read, still on its way. */
  inFlight?: Promise<unknown> | null;
  /** Ends the wait of a read that was refused as busy, so it goes again now. */
  endWait?: (() => void) | null;
  /** A change came while `inFlight` was on its way: it reads again unless `inFlight` already covers it. */
  feedAgain?: boolean;
  /** Latest affecting feed cursor received while `inFlight` was on its way, or "mismatch" if incompatible. */
  feedAgainCursor?: string | "mismatch" | null;
  /** Everything behind `feedAgain` only wrote content, so a live page can wait its turn. */
  feedAgainPaced?: boolean;
  /** How many writes hold back the feed's reads. */
  feedHolds?: number;
  /** How many screens hold this page live. */
  liveHolds?: number;
  /** When the latest read started, in ms since the epoch. */
  readStartedAt?: number;
  /** The wait for a live page's next read, until any read starts. */
  liveWait?: object | null;
  /** The read on its way is the one a live page ends with, so it lands though no screen shows the page. */
  closing?: boolean;
  /** Only file content changed while the file list's `inFlight` was on its way: it reads again unless that settles it. */
  contentChanged?: boolean;
}

export function createWorkspaceData(options: {
  readonly signIn: Pick<SignIn, "client" | "isCurrent" | "origin" | "userId">;
  readonly workspaceId: string;
  readonly cache: ReadCache;
  readonly holdMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The server answered 404 for the workspace: the store has stopped and cleared. */
  readonly onGone?: () => void;
  /** Try again on a store that has gone: the account opens the workspace in a new store. */
  readonly reopen?: () => void;
  /** A read from the server that still counts showed these messages. */
  readonly onMessages?: (messages: readonly ChatMessage[]) => void;
  /** A fileChats read from the server that still counts listed these comment thread IDs. */
  readonly onThreads?: (threadIds: readonly string[]) => void;
  /** A read that fails offline probes the feed before `reach` says so, and the feed retries without a hold. */
  readonly probes?: boolean;
}): WorkspaceData {
  const { signIn, workspaceId, cache } = options;
  const holdMs = options.holdMs ?? FEED_HOLD_MS;
  const wait = options.sleep ?? sleep;
  const scope = cacheScope(signIn, workspaceId);
  const lane = readLane(signIn);
  const everything = new AbortController();
  let hasGone = false;
  let restoring = false;
  const entries = new Map<string, Entry>();
  const readsOf = (view: View<unknown>) =>
    requestGenerations(view.mustConfirm ? everything.signal : undefined);
  let stopped = false;
  let running = false;
  const changeListeners = new Set<(changed: FeedChanges | null, cursor: string) => void>();
  let feed: AbortController | null = null;
  // Where the feed reads from next: the persisted watermark (when valid) or the oldest cursor among what the store shows.
  let cursor: string | null = null;
  // Object IDs changed in the feed since `views.files` was read fresh; null means fall back to conservative invalidation.
  let filesChangedSinceRead: Set<string> | null = null;
  let feedState: FeedState = { problem: null, failures: 0, reach: "answering", drops: 0 };
  const feedListeners = new Set<() => void>();
  function setFeed(next: FeedState) {
    feedState = next;
    for (const listener of feedListeners) listener();
  }
  let responses = 0;
  let feedFailing: string | null = null;
  // Cancelling a probe resets the displayed reach. Only a server answer can restart read-ahead.
  let waitingForAnswer = false;
  function setReach(reach: FeedState["reach"]) {
    if (options.probes && reach !== "answering") waitingForAnswer = true;
    if (reach !== feedState.reach) setFeed({ ...feedState, reach });
  }
  function answered() {
    responses += 1;
    if (waitingForAnswer) {
      waitingForAnswer = false;
      // Apply the answer (including any invalidations and screen reads) before taking more work.
      if (queued.length > 0) void Promise.resolve().then(drain);
    }
    setReach("answering");
  }
  function wentOffline(seen: number, read: boolean) {
    if (seen !== responses || (read && feedFailing !== null && feedFailing !== "offline")) return;
    const canProbe = running && cursor !== null && feedFailing === null;
    if (read && options.probes && feedState.reach === "answering" && canProbe) return probe();
    if (!read || feedState.reach !== "probing") setReach("offline");
  }
  function probe() {
    stopFeed();
    if (feedState.reach !== "offline") setReach("probing");
    startFeed(true);
  }
  const endWaits = () => {
    for (const target of entries.values())
      if (stopped || target.listeners.size > 0) target.endWait?.();
  };
  const failing = () =>
    [...entries.values()].filter(
      (t) => t.listeners.size > 0 && t.state.problem && !t.state.loading,
    );
  const clearing = new Map<string, { mark: SentMark; taken: boolean }>();
  let chatsRead: readonly ChatGroup[] | null = null;
  // The threads the feed named since `chatsRead`, so the feed's next read asks only for them, or null when only a whole
  // read will do: a change named no thread, a read failed, or a screen marked the list stale.
  let chatsChanged: Set<string> | null = null;
  // The same since the latest chats read started, which becomes `chatsChanged` once that read lands.
  let chatsChangedSinceRead: Set<string> | null = null;
  let readsChangedChats = true;
  function noteChangedChats(threadIds: readonly string[]) {
    if (threadIds.length === 0) chatsChanged = chatsChangedSinceRead = null;
    for (const id of threadIds) {
      chatsChanged?.add(id);
      chatsChangedSinceRead?.add(id);
    }
  }
  /** The chats with only `changed` read again, or the whole list when the server or its answer calls for that. */
  async function readChats(
    changed: ReadonlySet<string>,
    previous: readonly ChatGroup[],
    from: string,
    signal: AbortSignal,
    turn: Turn,
  ): Promise<Read<readonly ChatGroup[]>> {
    try {
      const { value, cursor: at } = await readChangedChats(
        signIn.client,
        workspaceId,
        previous,
        changed,
        signal,
        turn,
      );
      // It holds only the changes the feed has named, so it is no newer than the feed was as it started.
      if (floorOf(at) === floorOf(from)) return { value, cursor: earlierCursor(at, from) };
    } catch (error) {
      if (!(error instanceof ServerError && ["refused", "invalid"].includes(error.problem)))
        throw error;
      if (error.status === 400) readsChangedChats = false;
    }
    return views.chats.read(signIn.client, workspaceId, signal, turn);
  }
  const withCleared = (groups: readonly ChatGroup[] | null) =>
    clearing.size === 0
      ? groups
      : (groups?.map((group) => {
          const less = group.unreadThreadIds.reduce(
            (sum, id) => sum + (clearing.has(id) ? (group.unreadByThread[id] ?? 0) : 0),
            0,
          );
          return less > 0
            ? { ...group, unreadCount: Math.max(0, group.unreadCount - less) }
            : group;
        }) ?? null);
  function received(view: View<unknown>, value: unknown) {
    if (view.id !== views.chats.id) return value;
    chatsRead = value as readonly ChatGroup[];
    return withCleared(chatsRead);
  }
  function showChats() {
    const target = entries.get(views.chats.id);
    if (target && chatsRead) set(target, { ...target.state, value: withCleared(chatsRead) });
  }
  /** Shows the thread's count gone, if the chats showed one, and says whether it did. */
  function clear(threadId: string, mark: SentMark) {
    if (!chatsRead?.some((group) => (group.unreadByThread[threadId] ?? 0) > 0)) return false;
    clearing.set(threadId, { mark, taken: false });
    showChats();
    return true;
  }
  function correct(threadId: string, messageId: string) {
    const found = clearing.get(threadId);
    if (found?.mark.messageId !== messageId) return;
    found.taken = true;
    const cleared = () => {
      if (!chatsRead || chatsRead.some((group) => (group.unreadByThread[threadId] ?? 0) > 0))
        return false;
      clearing.delete(threadId);
      showChats();
      return true;
    };
    if (cleared()) return;
    const inFlight = entries.get(views.chats.id)?.inFlight;
    if (!inFlight) return void readAgain(views.chats);
    void inFlight.then(() => {
      if (live() && clearing.get(threadId) === found && !cleared()) void readAgain(views.chats);
    });
  }
  function seed(
    found: readonly Cached[],
    lazy: readonly LazyCached[] = [],
    savedWatermark: string | null = null,
  ) {
    let oldestCursor: string | null = null;
    const floors = new Set<number>();
    const noteCursor = (c: string | null) => {
      if (c === null) return;
      floors.add(floorOf(c));
      oldestCursor = oldestCursor === null ? c : earlierCursor(oldestCursor, c);
    };
    for (const cached of found) {
      if (cached.stale && cached.prefetched) continue;
      const target = entry(cached.view);
      const value = received(cached.view, cached.value);

      const stale = target.stale || cached.stale;
      target.onDisk = false;
      target.state = {
        ...target.state,
        value,
        fromCache: true,
        ...(stale ? { stale: true } : {}),
      };
      target.stale = stale;
      if (stale && !cached.stale) cache.markStale(scope, cached.view.id);
      target.cursor = cached.cursor;
      target.prefetched = cached.prefetched;
      shown(target);
      noteCursor(cached.cursor);
      // A saved list may predate post lanes. Refresh all threads once before applying feed deltas.
      if (cached.view.id === views.chats.id) chatsChanged = null;
    }
    for (const meta of lazy) {
      if (meta.stale && meta.prefetched) continue;
      const target = entry(meta.view);
      if (target.state.value === null) {
        const stale = target.stale || meta.stale;
        target.onDisk = true;
        target.stale = stale;
        if (stale && !meta.stale) cache.markStale(scope, meta.view.id);
        target.cursor = meta.cursor;
        target.prefetched = meta.prefetched;
      }
      noteCursor(meta.cursor);
    }
    const validWatermark =
      savedWatermark !== null &&
      isCursor(savedWatermark) &&
      oldestCursor !== null &&
      floors.size === 1 &&
      floors.has(floorOf(savedWatermark))
        ? savedWatermark
        : null;
    const seeded = validWatermark ?? oldestCursor;
    if (seeded !== null) cursor = cursor === null ? seeded : earlierCursor(cursor, seeded);
    const filesEntry = entries.get(views.files.id);
    if (
      filesEntry &&
      !filesEntry.stale &&
      filesEntry.state.value !== null &&
      filesEntry.cursor !== null
    ) {
      filesChangedSinceRead = new Set();
    } else {
      filesChangedSinceRead = null;
    }
  }
  seed(cache.entries(scope), cache.lazyEntries(scope), cache.watermark(scope));

  function applyCached(
    target: Entry,
    cached: Cached,
    extra: Partial<ViewState<unknown>> = {},
    keepProblem = false,
  ) {
    target.onDisk = false;
    target.stale = target.stale || cached.stale;
    target.cursor = cached.cursor;
    target.prefetched = cached.prefetched;
    const value = received(target.view, cached.value);
    set(target, {
      ...target.state,
      value,
      loading: false,
      fromCache: true,
      ...(keepProblem ? {} : { problem: null }),
      ...(target.stale ? { stale: true } : {}),
      ...extra,
    });
    shown(target);
  }

  let nextHydration = 0;
  function hydrateTarget(target: Entry): boolean {
    if (!target.onDisk || target.hydrating || target.inFlight) return Boolean(target.hydrating);
    // If a superseded hydration already moved the row into ReadCache memory, recover it synchronously.
    const loaded = cache.get(scope, target.view.id);
    if (loaded) {
      applyCached(target, loaded, {}, true);
      return false;
    }
    const pending = cache.hydrate(scope, target.view.id);
    if (!pending) {
      target.onDisk = false;
      return false;
    }
    const hydration = ++nextHydration;
    target.hydrating = hydration;
    if (target.listeners.size > 0 && target.state.value === null && !target.state.loading)
      set(target, { ...target.state, loading: true });
    void pending.then((hydrated) => {
      const current = target.hydrating === hydration;
      if (current) target.hydrating = false;
      if (stopped) return;
      // A drop, replace, gone, newer hydration, successful read, or in-flight read supersedes publishing now.
      if (!target.onDisk || target.inFlight || target.state.value !== null) return;
      if (!current) {
        // A superseding network read already failed before hydration resolved: preserve the cached fallback
        // with its stale flag and error without starting another network read.
        if (!target.hydrating && hydrated) applyCached(target, hydrated, {}, true);
        return;
      }
      if (hydrated) {
        applyCached(target, hydrated);
        if (target.listeners.size > 0 && live() && (target.stale || target.view.mustConfirm))
          void read(target);
        return;
      }
      // Preserve onDisk when lazy metadata survived a transient SQLite read failure so feed guards still apply.
      target.onDisk = cache.hasLazy(scope, target.view.id);
      if (target.listeners.size > 0 && live() && target.state.value === null) void read(target);
      else if (target.state.loading) set(target, { ...target.state, loading: false });
    });
    return true;
  }

  // A scope with nothing in memory, as at launch, reads its listing rows + non-listing metadata first. Until it has,
  // every view shows as loading and nothing reads from the server; then each open view without a fresh value reads
  // (hydrating from disk first if present), and the feed starts from the cursors of what the file held.
  const pendingInvalidations = new Map<string, { readonly view: View<unknown>; drop: boolean }>();
  const restored = cache.restore(scope);
  if (restored) {
    restoring = true;
    void restored.then(() => {
      restoring = false;
      if (stopped) return;
      // What the cache holds now, so a drop or clear since the file was read wins here too.
      seed(cache.entries(scope), cache.lazyEntries(scope), cache.watermark(scope));
      if (pendingInvalidations.size > 0) {
        const queuedInvalidations = [...pendingInvalidations.values()];
        pendingInvalidations.clear();
        for (const { view, drop } of queuedInvalidations) {
          cache.markStale(scope, view.id);
          const target = entries.get(view.id);
          if (!target) continue;
          if (drop) {
            target.onDisk = false;
            target.hydrating = false;
            if (target.listeners.size === 0) {
              forget(target);
              entries.delete(view.id);
              continue;
            }
          }
          target.stale = true;
          if (!target.state.stale) target.state = { ...target.state, stale: true };
        }
      }
      for (const target of entries.values()) {
        if (target.listeners.size > 0 && target.onDisk && hydrateTarget(target)) continue;
        if (
          target.listeners.size > 0 &&
          live() &&
          (target.state.value === null || target.stale || target.view.mustConfirm)
        )
          void read(target);
        else if (target.state.loading) set(target, { ...target.state, loading: false });
      }
      startFeed();
      drain();
    });
  }

  const live = () => !stopped && signIn.isCurrent();
  // The message each thread's mark is on its way at, and the one the server last took, each with the messages shown up
  // to it and whether it cleared.
  type SentMark = { messageId: string; shown: Set<string>; cleared: boolean; madeAt: number };
  const sending = new Map<string, SentMark>();
  const marked = new Map<string, SentMark>();
  const inTime = ({ madeAt }: SentMark) => {
    const waitedMs = Date.now() - madeAt;
    // A clock moved back can't say how long it was.
    return waitedMs >= 0 && waitedMs < MARK_WAITS_MS;
  };
  const isGone = (error: unknown) => error instanceof ServerError && error.problem === "not-found";

  /**
   * The workspace may no longer reach this phone: nothing of it stays, in the cache or on screen, and each view shows
   * a failed read. Its caller has checked that the answer still counts.
   */
  function gone() {
    hasGone = true;
    cache.drop(scope);
    store.stop();
    for (const target of entries.values()) {
      target.onDisk = false;
      target.hydrating = false;
      set(target, {
        value: null,
        loading: false,
        problem: "refused",
        failures: target.state.failures + 1,
      });
    }
    options.onGone?.();
  }

  function entry(view: View<unknown>): Entry {
    let found = entries.get(view.id);
    if (!found) {
      const state: ViewState<unknown> = hasGone
        ? { value: null, loading: false, problem: "refused", failures: 1 }
        : { value: null, loading: restoring, problem: null, failures: 0 };
      found = {
        view,
        order: 0,
        state,
        listeners: new Set(),
        stale: false,
        cursor: null,
        reads: readsOf(view),
      };
      entries.set(view.id, found);
    }
    return found;
  }

  const due = (target: Entry) =>
    live() &&
    !target.state.loading &&
    !target.hydrating &&
    (target.state.value === null ||
      target.stale ||
      (target.view.mustConfirm && target.state.fromCache) ||
      aged(target));
  // A value from the cache has no time it was read, so it reads again too.
  const aged = (target: Entry) =>
    target.view.readsAgainMs !== undefined &&
    target.state.value !== null &&
    target.state.problem === null &&
    (target.state.readAt === undefined ||
      Date.now() - target.state.readAt >= target.view.readsAgainMs);

  function set(target: Entry, state: ViewState<unknown>) {
    target.state = state;
    for (const listener of target.listeners) listener();
  }

  function shown(target: Entry) {
    if (!target.prefetched || target.listeners.size === 0 || target.state.value === null) return;
    target.prefetched = false;
    const cached = cache.get(scope, target.view.id);
    if (cached) cache.set(scope, { ...cached, prefetched: undefined });
  }

  function reconcileFiles(
    previous: readonly WorkspaceFile[] | null,
    next: readonly WorkspaceFile[],
    atCursor: string | null,
  ) {
    const prevByPath = previous ? filesByPathOf(previous) : null;
    const nextByPath = filesByPathOf(next);
    for (const [id, target] of entries) {
      // A stale view already reads again, but a live page's next read can wait its turn.
      if ((target.stale && !target.liveHolds) || (target.state.value === null && !target.onDisk))
        continue;
      let path: string | null = null;
      let loadedObjectId: string | null | undefined;
      if (id.startsWith("page:")) {
        path = id.slice("page:".length);
        const val = target.state.value as PageRead | null;
        if (val?.kind === "page") loadedObjectId = val.objectId;
        else if (val !== null) loadedObjectId = null;
      } else if (id.startsWith("sketch:")) {
        path = id.slice("sketch:".length);
        const val = target.state.value as SketchReadResult | null;
        if (val?.kind === "sketch") loadedObjectId = val.objectId;
        else if (val !== null) loadedObjectId = null;
      } else if (id.startsWith("fileChats:")) {
        path = id.slice("fileChats:".length);
        const val = target.state.value as FileChatsRead | null;
        if (val !== null) loadedObjectId = val.fileObjectId;
      }
      if (path === null) continue;
      if (atCursor !== null && target.cursor !== null && cursorCovers(target.cursor, atCursor))
        continue;
      if (loadedObjectId === undefined && prevByPath === null) continue;
      const nextObjectId = nextByPath.get(path)?.objectId ?? null;
      const knownObjectId =
        loadedObjectId !== undefined ? loadedObjectId : (prevByPath!.get(path)?.objectId ?? null);
      if (nextObjectId === knownObjectId) continue;
      if (target.listeners.size > 0) {
        markOpenStale(target);
        reread(target, false, atCursor);
      } else {
        forget(target);
        markStale(target);
      }
    }
  }

  function read(
    target: Entry,
    by:
      | "person"
      | "feed"
      | { readonly signal: AbortSignal; readonly promote: () => boolean } = "person",
    /** How many busy failures in a row this read follows (BUSY_WAITS_MS). */
    attempt = 0,
  ): Promise<unknown> {
    target.endWait?.();
    target.ahead = null;
    target.liveWait = null;
    target.closing = false;
    target.left = false;
    target.readStartedAt = Date.now();
    if (typeof by === "string") {
      // A screen's or feed's read starts after every change reported so far, so it answers them all.
      target.inFlight = null;
      target.feedAgain = false;
      target.feedAgainCursor = null;
      target.contentChanged = false;
    }
    const active = target.view.mustConfirm ? target.reads.nextAbortable() : null;
    const request = active?.id ?? target.reads.next();
    const seen = responses;
    const from = cursor;
    const unseen = target.prefetched || target.state.value === null;
    const ahead = typeof by === "string" ? null : by;
    let isAhead = ahead !== null;
    const retiring =
      target.view.id === views.chats.id ? [...clearing].filter(([, found]) => found.taken) : [];
    const retire = () => {
      for (const [threadId, found] of retiring)
        if (clearing.get(threadId) === found) clearing.delete(threadId);
    };
    // While it waits to be sent, a newer read or the last screen closing makes it pointless.
    let unsent = false;
    const turn: Turn = {
      get order() {
        return target.order;
      },
      stillWanted() {
        const shows = !target.left || target.awaited || target.liveHolds || target.closing;
        unsent = !target.reads.isLatest(request) || !shows;
        return !unsent;
      },
    };
    let ask = (signal: AbortSignal) =>
      target.view.read(signIn.client, workspaceId, signal, turn, target.state.value);
    if (target.view.id === views.chats.id) {
      // A mark the server took shows once this read lands, so its thread is asked for too.
      const changed = new Set([...(chatsChanged ?? []), ...retiring.map(([threadId]) => threadId)]);
      const previous = chatsRead;
      if (
        by === "feed" &&
        readsChangedChats &&
        previous !== null &&
        from !== null &&
        chatsChanged !== null &&
        changed.size > 0 &&
        changed.size <= PHONE_CHAT_THREADS_MAX
      )
        ask = (signal) => readChats(changed, previous, from, signal, turn);
      chatsChanged = null;
      chatsChangedSinceRead = new Set();
    }
    if (!isAhead) {
      target.hydrating = false;
      set(target, { ...target.state, loading: true });
    }
    const reading = ahead
      ? ask(ahead.signal)
      : lane.screen(() => ask(active?.signal ?? everything.signal), by === "person");
    if (ahead) {
      target.ahead = {
        promote() {
          if (!isAhead || !target.reads.isLatest(request) || !ahead.promote()) return false;
          isAhead = false;
          target.ahead = null;
          set(target, { ...target.state, loading: true });
          return true;
        },
      };
    }
    const own = reading.then(
      (answer) => {
        if (target.reads.isLatest(request)) target.ahead = null;
        if (live()) answered();
        if (!live() || !target.reads.isLatest(request)) return;
        target.onDisk = false;
        target.hydrating = false;
        const covered =
          !target.feedAgain ||
          (answer.cursor !== null &&
            target.feedAgainCursor !== null &&
            target.feedAgainCursor !== undefined &&
            target.feedAgainCursor !== "mismatch" &&
            cursorCovers(answer.cursor, target.feedAgainCursor));
        if (covered) {
          target.feedAgain = false;
          target.feedAgainCursor = null;
        } else if (target.view.mustConfirm) {
          return;
        }
        const stale = !covered || answer.unsettled === true;
        target.stale = stale;
        target.cursor = answer.cursor;
        const previous = unseen
          ? null
          : target.view.id === views.chats.id
            ? chatsRead
            : target.state.value;
        const value = target.view.carry ? target.view.carry(previous, answer.value) : answer.value;
        const shownAs = target.view.shownAs;
        target.prefetched =
          target.listeners.size === 0 &&
          !target.closing &&
          shownAs !== undefined &&
          (unseen || shownAs(value) !== shownAs(previous));
        const saved = { view: target.view, value, cursor: answer.cursor, stale };
        cache.set(scope, { ...saved, prefetched: target.prefetched || undefined });
        // The app saved what it had as it went to the background, before this answer.
        if (!running && (target.liveHolds || target.closing)) cache.flush();
        if (target.view.id === views.files.id) {
          reconcileFiles(
            previous as readonly WorkspaceFile[] | null,
            value as readonly WorkspaceFile[],
            answer.cursor,
          );
          filesChangedSinceRead = covered && answer.cursor !== null ? new Set() : null;
        }
        if (target.view.id === views.chats.id)
          chatsChanged = answer.missingChatLanes
            ? null
            : covered
              ? new Set()
              : chatsChangedSinceRead;
        retire();
        set(target, {
          value: received(target.view, value),
          loading: false,
          problem: null,
          failures: target.state.failures,
          readAt: Date.now(),
        });
        if (target.view.messages) options.onMessages?.(target.view.messages(value));
        if (target.view.threads) options.onThreads?.(target.view.threads(value));
        if (covered && answer.cursor !== null)
          follow(from === null ? answer.cursor : laterCursor(answer.cursor, from));
        return value;
      },
      (error: unknown) => {
        if (target.reads.isLatest(request)) target.ahead = null;
        // An answer that no longer counts says nothing, not even that the workspace has gone.
        if (!live() || !target.reads.isLatest(request)) return;
        if (target.view.id === views.files.id) filesChangedSinceRead = null;
        if (isGone(error)) return gone();
        if (unsent && error instanceof ServerError && error.problem === "cancelled") {
          forget(target);
          // A screen opened again just as it was given up.
          if (target.listeners.size > 0) void read(target);
          else if (target.stale) markStale(target);
          return;
        }
        if (retiring.length > 0) {
          retire();
          showChats();
        }
        const problem = shownProblem(error);
        if (problem === "offline") wentOffline(seen, true);
        else if (problem !== null) answered();
        if (problem === null || isAhead) return;
        if (
          error instanceof ServerError &&
          error.status !== null &&
          error.status >= 500 &&
          problem === "server-busy" &&
          attempt < (error.code === "server_busy" ? BUSY_WAITS_MS.length : BUSY_RETRIES) &&
          target.listeners.size > 0
        ) {
          // Still loading, showing the value read before or else the one kept on disk. The read, and so a refresh, ends
          // with the last of these reads.
          const kept =
            target.state.value === null && target.onDisk ? cache.get(scope, target.view.id) : null;
          if (kept) applyCached(target, kept, { loading: true }, true);
          const goAgain = (next: number) => () => {
            if (!live()) return;
            // Whoever waits for this read gets the one that replaced it.
            if (!target.reads.isLatest(request)) return target.inFlight;
            target.endWait = null;
            if (target.listeners.size > 0)
              return read(target, typeof by === "string" ? by : "person", next);
            set(target, {
              ...target.state,
              loading: false,
              problem,
              failures: target.state.failures + 1,
            });
          };
          const waiting = new AbortController();
          target.endWait = () => waiting.abort();
          // A wait that is cut short isn't used up: refused again, the read waits as long again.
          return wait(BUSY_WAITS_MS[attempt]!, waiting.signal).then(
            goAgain(attempt + 1),
            goAgain(attempt),
          );
        }
        const fallback =
          target.state.value === null && target.onDisk ? cache.get(scope, target.view.id) : null;
        if (fallback) {
          applyCached(target, fallback, { problem, failures: target.state.failures + 1 }, true);
          return;
        }
        set(target, {
          ...target.state,
          loading: false,
          problem,
          failures: target.state.failures + 1,
        });
      },
    );
    if (typeof by === "string") {
      target.inFlight = own;
      void own.finally(() => {
        if (target.inFlight !== own) return;
        target.inFlight = null;
        const contentChanged = target.contentChanged;
        target.contentChanged = false;
        if (!target.feedAgain && !(contentChanged && !fileListCurrent(target))) {
          if (!stopped && target.state.value === null && target.onDisk && !target.hydrating) {
            const fallback = cache.get(scope, target.view.id);
            if (fallback) applyCached(target, fallback, {}, true);
          }
          return;
        }
        target.feedAgain = false;
        target.feedAgainCursor = null;
        if (!live()) return;
        if (target.listeners.size > 0) reread(target, false, null, target.feedAgainPaced);
        else markStale(target);
      });
    }
    return own;
  }

  type QueuedAhead =
    | { readonly kind: "page"; readonly path: string; readonly bucket: string }
    | { readonly kind: "view"; readonly view: View<unknown> };
  let queued: QueuedAhead[] = [];
  const tried = new Set<string>();
  const buckets = new Map<string, { kept: number; reading: number }>();
  function drain() {
    // Without a cursor there's no feed to wake us. A read can establish the first cursor.
    if (waitingForAnswer && cursor !== null) return;
    let next = 0;
    while (next < queued.length && running && live() && !restoring && lane.free()) {
      const item = queued[next]!;
      if (item.kind === "view") {
        queued.splice(next, 1);
        const found = entries.get(item.view.id);
        if (
          found &&
          (found.listeners.size > 0 ||
            found.state.loading ||
            found.ahead ||
            found.hydrating ||
            ((found.state.value !== null || found.onDisk) && !found.stale))
        )
          continue;
        const target = found ?? entry(item.view);
        void lane.ahead(everything.signal, async (signal, promote) => {
          await read(target, { signal, promote });
          if (
            signal.aborted &&
            !stopped &&
            live() &&
            target.listeners.size === 0 &&
            !target.state.loading &&
            (target.state.value === null || target.stale) &&
            !queued.some(
              (queuedItem) => queuedItem.kind === "view" && queuedItem.view.id === item.view.id,
            )
          )
            queued.push(item);
        });
        continue;
      }
      const { path, bucket } = item;
      const allowance = buckets.get(bucket) ?? { kept: 0, reading: 0 };
      buckets.set(bucket, allowance);
      if (allowance.kept < PREFETCH_MAX && allowance.kept + allowance.reading >= PREFETCH_MAX) {
        next += 1;
        continue;
      }
      queued.splice(next, 1);
      if (allowance.kept >= PREFETCH_MAX) continue;
      const view = views.page(path);
      const found = entries.get(view.id);
      if (
        found &&
        (found.listeners.size > 0 ||
          found.state.value !== null ||
          found.onDisk ||
          found.hydrating ||
          found.state.loading ||
          found.ahead)
      )
        continue;
      tried.add(path);
      allowance.reading += 1;
      const target = found ?? entry(view);
      void lane.ahead(everything.signal, async (signal, promote) => {
        let promoted = false;
        const value = await read(target, {
          signal,
          promote: () => {
            promoted = promote();
            return promoted;
          },
        });
        allowance.reading -= 1;
        if (!promoted && (value as PageRead | undefined)?.kind === "page") allowance.kept += 1;
        else if (signal.aborted) {
          tried.delete(path);
          queued.push(item);
        }
      });
    }
  }
  const leaveLane = lane.onFree(drain);

  /** Starts the feed from a read's cursor, or moves it back to one older than its own. */
  function follow(readCursor: string) {
    if (cursor === null) {
      cursor = readCursor;
      cache.setWatermark(scope, cursor);
      startFeed();
      return;
    }
    const earlier = earlierCursor(cursor, readCursor);
    if (earlier === cursor) return;
    cursor = earlier;
    cache.setWatermark(scope, cursor);
    stopFeed();
    startFeed();
  }

  function startFeed(quick = false) {
    if (!running || feed !== null || cursor === null || !live()) return;
    const own = new AbortController();
    feed = own;
    void listen(own.signal, quick).finally(() => {
      if (feed === own) feed = null;
    });
  }

  function stopFeed() {
    setReach(feedState.reach === "probing" ? "answering" : feedState.reach);
    feed?.abort();
    feed = null;
  }

  // Each run of the feed counts its own failures, so one started again begins from none.
  async function listen(signal: AbortSignal, quick: boolean) {
    let failures = 0;
    let shown = false;
    while (!signal.aborted && live() && cursor !== null) {
      let answer: FeedAnswer;
      const seen = responses;
      const hold = quick || (failures > 0 && options.probes) ? 0 : holdMs;
      const probeTimeout = signIn.client.slowLink?.() ? SLOW_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
      const ask = { holdMs: hold, signal, timeoutMs: quick ? probeTimeout : undefined };
      quick = false;
      try {
        answer = await readChanges(signIn.client, workspaceId, cursor, ask);
      } catch (error) {
        // A request of a feed that has stopped, or been started again, says nothing, not even that the workspace has
        // gone. A 401 has ended the sign-in.
        if (
          signal.aborted ||
          !live() ||
          (error instanceof ServerError &&
            (error.problem === "signed-out" || error.problem === "cancelled"))
        )
          return;
        if (isGone(error)) return gone();
        failures += 1;
        const delay = Math.min(FEED_RETRY_MS * 2 ** (failures - 1), FEED_RETRY_MAX_MS);
        const problem = shownProblem(error);
        feedFailing = problem ?? "failing";
        if (problem === "offline") wentOffline(seen, false);
        else answered();
        if (
          problem !== null &&
          !shown &&
          (failures >= FEED_FAILURES_SHOWN || delay >= FEED_RETRY_MAX_MS)
        ) {
          shown = true;
          setFeed({ ...feedState, problem, failures: feedState.failures + 1 });
        }
        try {
          await wait(delay, signal);
        } catch {
          return;
        }
        continue;
      }
      const recovered = failures > 0;
      failures = 0;
      shown = false;
      if (signal.aborted || !live()) return;
      feedFailing = null;
      answered();
      if (feedState.problem !== null) setFeed({ ...feedState, problem: null });
      const prevCursor = cursor;
      cursor = answer.cursor;
      apply(answer);
      if (!answer.replace && cursor !== null && cursor !== prevCursor)
        cache.setWatermark(scope, cursor);
      for (const listener of changeListeners)
        listener(answer.replace ? null : answer.changed, answer.cursor);
      if (recovered) options.onMessages?.([]);
    }
  }

  /** Drops the answer of a read in flight for a view no screen has open: it may predate the change. */
  function forget(target: Entry) {
    target.endWait?.();
    target.endWait = null;
    target.ahead = null;
    target.liveWait = null;
    target.closing = false;
    target.inFlight = null;
    target.feedAgain = false;
    target.feedAgainCursor = null;
    target.reads.next();
    if (target.state.loading) set(target, { ...target.state, loading: false });
  }

  /** Marks the view stale internally and in ReadCache without flipping `state.stale` on an open UI view. */
  function markCacheStale(target: Entry) {
    target.stale = true;
    cache.markStale(scope, target.view.id);
  }

  function markStale(target: Entry) {
    markCacheStale(target);
    if (!target.state.stale) set(target, { ...target.state, stale: true });
  }

  /** A view that must be confirmed says at once that it is in doubt. */
  function markOpenStale(target: Entry) {
    if (target.view.mustConfirm) markStale(target);
    else markCacheStale(target);
  }

  /**
   * Reads an open view again for a change. While a read is already on its way, later changes coalesce onto it and
   * take one more read only if its answer does not already cover `atCursor`. `now`, as for `replace`, reads at once.
   * `paced`, for a change that only wrote content, waits until a live page's last read is LIVE_READ_MS old.
   */
  function reread(target: Entry, now = false, atCursor: string | null = null, paced = false) {
    if (target.inFlight && !now) {
      target.feedAgainPaced = paced && (!target.feedAgain || target.feedAgainPaced === true);
      target.feedAgain = true;
      if (atCursor === null) {
        target.feedAgainCursor = "mismatch";
      } else if (target.feedAgainCursor === null || target.feedAgainCursor === undefined) {
        target.feedAgainCursor = atCursor;
      } else if (target.feedAgainCursor !== "mismatch") {
        target.feedAgainCursor =
          floorOf(target.feedAgainCursor) === floorOf(atCursor)
            ? laterCursor(target.feedAgainCursor, atCursor)
            : "mismatch";
      }
      return;
    }
    // Already marked stale, so the release reads it.
    if (target.feedHolds && !now) return;
    // A clock moved back never makes the wait longer.
    const left =
      paced && target.liveHolds
        ? Math.min(LIVE_READ_MS, (target.readStartedAt ?? 0) + LIVE_READ_MS - Date.now())
        : 0;
    if (left <= 0) return void read(target, "feed");
    if (target.liveWait) return;
    const own = (target.liveWait = {});
    void wait(left, everything.signal).then(
      () => {
        if (live() && target.liveWait === own) void read(target, "feed");
      },
      () => {},
    );
  }

  /** Whether the file list stays right until a file is added, moved or removed. */
  const fileListCurrent = (target: Entry) =>
    !target.stale &&
    target.state.problem === null &&
    (target.state.value !== null || target.onDisk === true);

  function apply(answer: FeedAnswer) {
    if (answer.replace) {
      filesChangedSinceRead = null;
      cache.drop(scope);
      chatsRead = null;
      for (const [id, target] of entries) {
        if (target.listeners.size > 0) {
          target.onDisk = false;
          target.hydrating = false;
          target.stale = false;
          target.cursor = null;
          set(target, {
            value: null,
            loading: true,
            problem: null,
            failures: target.state.failures,
          });
          reread(target, true);
          continue;
        }
        target.onDisk = false;
        target.hydrating = false;
        forget(target);
        entries.delete(id);
      }
      return;
    }
    const filesEntry = entries.get(views.files.id);
    // A read on its way answers a change that only wrote content, unless it fails or answers an unsettled list.
    const fileListKept =
      answer.changed.fileListUnchanged === true &&
      filesEntry !== undefined &&
      (Boolean(filesEntry.inFlight) || fileListCurrent(filesEntry));
    if (fileListKept && filesEntry.inFlight) filesEntry.contentChanged = true;
    // A list restored from cache.db late starts with no set, and a kept one may not be read again to begin it.
    if (fileListKept && fileListCurrent(filesEntry) && filesEntry.state.value !== null)
      filesChangedSinceRead ??= new Set();
    // What a kept list says of these files still holds, so they count as changed for this answer only.
    let changedFileIds = filesChangedSinceRead;
    if (fileListKept) {
      if (changedFileIds !== null && answer.changed.files !== undefined)
        changedFileIds = new Set([...changedFileIds, ...answer.changed.files]);
    } else if (answer.changed.files !== undefined) {
      // Narrow file-change invalidation relies on `views.files` reloading to reconcile silent
      // path takeovers. When `views.files` has no subscriber to reload it, fall back to
      // conservative invalidation for all file-dependent views.
      if (
        answer.changed.files.length === 0 ||
        !filesEntry ||
        filesEntry.listeners.size === 0 ||
        !live()
      ) {
        filesChangedSinceRead = null;
      } else if (filesChangedSinceRead !== null) {
        for (const id of answer.changed.files) filesChangedSinceRead.add(id);
        if (filesChangedSinceRead.size > MAX_TRACKED_FILE_CHANGES) filesChangedSinceRead = null;
      }
      changedFileIds = filesChangedSinceRead;
    }
    const filesValue =
      (entries.get(views.files.id)?.state.value as readonly WorkspaceFile[] | null) ?? null;
    const chatsValue =
      (entries.get(views.chats.id)?.state.value as readonly ChatGroup[] | null) ?? null;
    const known: Known = {
      files: filesValue,
      chats: chatsValue,
      ...(filesValue ? { filesByPath: filesByPathOf(filesValue) } : {}),
      ...(chatsValue ? { groupsByThread: groupsByThreadOf(chatsValue) } : {}),
      changedFileIdsSinceFiles: changedFileIds,
      fileListKept,
      ...(answer.changed.pages ? { changedPagesSet: new Set(answer.changed.pages) } : {}),
      ...(answer.changed.chats ? { changedChatsSet: new Set(answer.changed.chats) } : {}),
    };
    const onlyContent =
      answer.changed.files === undefined || answer.changed.fileListUnchanged === true;
    for (const target of entries.values()) {
      if (
        !target.stale &&
        !target.view.mustConfirm &&
        target.cursor !== null &&
        cursorCovers(target.cursor, answer.cursor)
      )
        continue;
      if (!target.view.affectedBy(answer.changed, known, target.state.value)) continue;
      if (target.view.id === views.chats.id) noteChangedChats(answer.changed.chats ?? []);
      if (target.listeners.size > 0 || (target.closing && target.inFlight && onlyContent)) {
        markOpenStale(target);
        reread(target, false, answer.cursor, onlyContent);
        continue;
      }
      forget(target);
      markStale(target);
    }
  }

  async function readAgain(view: View<unknown>, invalidate = false) {
    const target = entry(view);
    if (restoring && restored) await restored;
    // After a write the old value is only an offline fallback, even if
    // this read fails, is superseded, or the app has just gone to sleep.
    if (invalidate) markStale(target);
    if (!live()) return;
    target.awaited = (target.awaited ?? 0) + 1;
    try {
      await read(target);
    } finally {
      target.awaited -= 1;
    }
  }

  const store: WorkspaceData = {
    workspaceId,
    isOpen: () => !stopped,
    instance: ++instances,
    state: <T>(view: View<T>) => entry(view).state as ViewState<T>,
    subscribe(view, listener) {
      const target = entry(view);
      target.listeners.add(listener);
      target.order = nextOrder();
      target.left = false;
      if (target.listeners.size === 1) {
        // A read from before anything listened, as after a widget is saved, may be of another object at the same path.
        if (view.mustConfirm && (target.inFlight || target.state.readAt !== undefined)) {
          // Marked first: `forget` tells the listener.
          target.stale = true;
          target.state = { ...target.state, stale: true };
          forget(target);
        }
        if (!(target.onDisk && hydrateTarget(target)) && !target.ahead?.promote() && due(target))
          void read(target);
        else target.endWait?.();
      }
      shown(target);
      return () => {
        // It stays tracked, so the feed still marks its saved row.
        if (!target.listeners.delete(listener) || target.listeners.size > 0) return;
        target.left = true;
        if (view.mustConfirm) forget(target);
      };
    },
    prefetch(view) {
      const target = entry(view);
      target.order = nextOrder();
      target.left = false;
      if (target.onDisk && hydrateTarget(target)) return;
      if (!target.ahead?.promote() && due(target)) void read(target);
    },
    prefetchAhead(list) {
      const seen = new Set(queued.map((item) => (item.kind === "view" ? item.view.id : null)));
      for (const view of list) {
        if (seen.has(view.id)) continue;
        seen.add(view.id);
        queued.push({ kind: "view", view });
      }
      drain();
    },
    prefetchPages(paths, bucket) {
      const fresh = new Map(
        paths
          .filter((path) => !tried.has(path))
          .map((path) => [
            path,
            {
              kind: "page" as const,
              path,
              bucket: bucket ?? path.slice(0, path.lastIndexOf("/") + 1),
            },
          ]),
      );
      queued = [
        ...fresh.values(),
        ...queued.filter((next) => next.kind !== "page" || !fresh.has(next.path)),
      ];
      drain();
    },
    retry(view) {
      if (hasGone) return options.reopen?.();
      const target = entry(view);
      target.order = nextOrder();
      target.left = false;
      if (live() && !target.state.loading) void read(target);
      else target.endWait?.();
    },
    refresh(view, refreshOptions) {
      if (hasGone) {
        options.reopen?.();
        return Promise.resolve();
      }
      entry(view).order = nextOrder();
      return readAgain(view, refreshOptions?.invalidate);
    },
    holdLive(view) {
      const target = entry(view);
      target.liveHolds = (target.liveHolds ?? 0) + 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        target.liveHolds! -= 1;
        // An entry dropped since, as by a delete, has nothing to catch up.
        if (target.liveHolds! > 0 || !live() || entries.get(view.id) !== target) return;
        // A read that started after the last change already catches up.
        if (target.stale && (!target.inFlight || target.feedAgain)) void read(target, "feed");
        target.closing = Boolean(target.inFlight);
      };
    },
    holdFeedReads(view) {
      const target = entry(view);
      target.feedHolds = (target.feedHolds ?? 0) + 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        target.feedHolds! -= 1;
        // A read on its way started after the change, or reads again for it.
        if (target.feedHolds! > 0 || !live() || !target.stale || target.inFlight) return;
        if (entries.get(view.id) !== target) return;
        if (target.listeners.size > 0) void read(target, "feed");
        else markStale(target);
      };
    },
    invalidate(view, drop = false) {
      if (view.id === views.chats.id) chatsChanged = chatsChangedSinceRead = null;
      if (view.id.startsWith("page:")) tried.delete(view.id.slice("page:".length));
      if (restoring) {
        const prior = pendingInvalidations.get(view.id);
        pendingInvalidations.set(view.id, { view, drop: drop || Boolean(prior?.drop) });
      }
      const target = entries.get(view.id);
      cache.markStale(scope, view.id);
      if (!target) return;
      if (drop) {
        target.onDisk = false;
        target.hydrating = false;
      }
      if (target.listeners.size > 0) {
        if (drop) forget(target);
        target.stale = true;
        if (!target.state.stale) set(target, { ...target.state, stale: true });
        if (live() && !restoring) void read(target);
        return;
      }
      forget(target);
      if (drop) {
        entries.delete(view.id);
        return;
      }
      target.stale = true;
      if (!target.state.stale) target.state = { ...target.state, stale: true };
    },
    save(view, value) {
      if (!live()) return;
      const target = entry(view);
      set(target, { ...target.state, value });
      cache.set(scope, { view, value, cursor: null, stale: false });
    },
    feed: () => feedState,
    subscribeFeed(listener) {
      feedListeners.add(listener);
      return () => void feedListeners.delete(listener);
    },
    subscribeChanges(listener) {
      changeListeners.add(listener);
      return () => void changeListeners.delete(listener);
    },
    retryFeed() {
      if (hasGone) return options.reopen?.();
      stopFeed();
      // An explicit retry must answer even when the workspace is idle.
      startFeed(true);
    },
    suspect() {
      if (live()) wentOffline(responses, true);
      return live() && feedState.reach !== "answering";
    },
    retryFailed() {
      if (!live()) return;
      for (const target of failing()) void read(target);
      endWaits();
      if (feedFailing) store.retryFeed();
    },
    resume() {
      if (running || !live()) return;
      running = true;
      const failed = options.probes ? failing() : [];
      const recovering = feedFailing || feedState.reach === "offline" || failed.length > 0;
      if (options.probes && cursor !== null && recovering) probe();
      else startFeed();
      for (const target of failed) void read(target);
      for (const target of entries.values())
        if (target.listeners.size > 0 && aged(target) && due(target)) void read(target);
      endWaits();
      drain();
    },
    pause() {
      running = false;
      setFeed({ ...feedState, drops: feedState.drops + 1 });
      stopFeed();
      // The app may not come back, so a live page's next read doesn't wait its turn.
      for (const target of entries.values()) {
        target.feedAgainPaced = false;
        if (target.liveWait && live()) void read(target, "feed");
      }
    },
    stop() {
      stopped = true;
      running = false;
      setFeed({ ...feedState, reach: "answering", drops: feedState.drops + 1 });
      leaveLane();
      stopFeed();
      everything.abort();
      endWaits();
    },
    markRead(threadId, messageId, clears, shown = []) {
      if (!live()) return Promise.resolve();
      const known = [marked.get(threadId), sending.get(threadId)].find(
        (mark) => mark?.messageId === messageId && shown.every((id) => mark.shown.has(id)),
      );
      if (known) {
        // The person is looking at these messages now, so a mark still waiting for them is good for as long again.
        known.madeAt = Date.now();
        if (clears && !known.cleared) {
          known.cleared = true;
          if (clear(threadId, known) && known === marked.get(threadId))
            correct(threadId, messageId);
        }
        return Promise.resolve();
      }
      const own = { messageId, shown: new Set(shown), cleared: clears, madeAt: Date.now() };
      sending.set(threadId, own);
      if (clears) clear(threadId, own);
      const { signal } = everything;
      return markThreadRead(signIn.client, workspaceId, threadId, messageId, signal, () =>
        inTime(own),
      )
        .then(
          () => {
            marked.set(threadId, own);
            if (own.cleared) correct(threadId, messageId);
          },
          (error: unknown) => {
            // As a read's 404 does, one that still counts says the workspace may be gone from this phone.
            if (live() && isGone(error)) return gone();
            if (!live() || clearing.get(threadId)?.mark !== own) return;
            clearing.delete(threadId);
            showChats();
          },
        )
        .finally(() => {
          if (sending.get(threadId) === own) sending.delete(threadId);
        });
    },
  };
  return store;
}
