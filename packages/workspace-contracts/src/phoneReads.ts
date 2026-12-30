import { z } from "zod";
import { WorkRecordId } from "./links";

// The answers to the workspace reads the phone makes through the relay, `POST /sync/:workspaceId/ops/:name`. The
// relay types each answer by its schema, and the phone parses each with it. An object drops keys it doesn't name,
// since a newer server may send more. A field older servers leave out is optional.

const text = (max = 4096) => z.string().min(1).max(max);
const revision = z.int().min(1);
const PublicationId = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().min(0);
const id = text(256);
const title = z.string().max(4096);
const GroupKind = z.enum(["group", "dm", "agent"]);
const Lane = z.enum(["posts", "chat"]);
/** A read the server's copy couldn't do. The phone tells apart only the refusals named here. */
const failed = z.object({ ok: z.literal(false) });
const refused = <const R extends readonly [string, ...string[]]>(...refusals: R) =>
  failed.extend({ refusal: z.optional(z.enum(refusals)) });

/** A transactional Collection as its list names it. */
export const CollectionListItem = z.object({ datasetId: text(64), name: text(1024) });

/** A Collection field as the phone keeps it: a select's colors are left out. */
const FieldDefinitionKept = z.union([
  z.object({
    name: text(65_536),
    type: z.enum(["text", "number", "checkbox", "date", "person", "url", "button"]),
  }),
  z.object({
    name: text(65_536),
    type: z.enum(["select", "multi-select"]),
    options: z.array(text(65_536)),
  }),
  z.object({
    name: text(65_536),
    type: z.literal("relation"),
    collection: text(65_536),
    many: z.boolean(),
  }),
]);

const fieldName = text(65_536);
/** A saved view as the phone keeps it. One this phone can't read, such as a newer kind, reads as null. */
const ViewKept = z
  .nullable(
    z.object({
      name: fieldName,
      kind: z.enum(["table", "board", "calendar"]),
      groupBy: z.nullable(fieldName),
      dateField: z.nullable(fieldName),
      sort: z.array(z.object({ field: fieldName, direction: z.enum(["asc", "desc"]) })),
    }),
  )
  .catch(null);

/** A document Collection: a folder of Markdown records described by its collection.yaml. */
export const DocumentCollectionSummary = z.object({
  path: text(512),
  name: text(512),
  description: z.nullable(z.string()),
  status: z.enum(["valid", "degraded"]),
  fields: z.array(FieldDefinitionKept),
  /** Its saved views, in collection.yaml's order. Absent from an older server, and read as absent when malformed. */
  views: z.optional(z.array(ViewKept)).catch(undefined),
});

const AppVersion = z.object({
  publicationId: PublicationId,
  authorityRevision: revision,
  appRoot: text(),
  sourceRevision: text(128),
  approved: z.boolean(),
  /** Absent reads as "link". */
  audience: z.optional(z.enum(["owner", "link"])),
  createdAtMs: z.optional(revision),
});

/** The chats on a file. */
export const FileChats = z.object({
  fileObjectId: z.nullable(id),
  threads: z.array(z.object({ id, title, updatedAtMs: count, ownerOnly: z.optional(z.boolean()) })),
});

const StreamPosition = z.object({ createdAtMs: count, lane: Lane, id });

const ChatMessage = z
  .object({
    id,
    threadId: id,
    authorKind: z.enum(["human", "agent", "automation", "link"]),
    authorDisplayName: text(256),
    authorUserId: z.optional(id),
    authorReported: z.optional(
      z.object({
        product: z.optional(id),
        version: z.optional(id),
        model: z.optional(id),
      }),
    ),
    body: z.string().max(1_048_576),
    createdAtMs: count,
    parentMessageId: z.optional(id),
    attachments: z.array(
      z.object({
        objectId: z.optional(id),
        pathHint: z.optional(text()),
        /** Matches this poll's picture to a saved comparison. It grants no access to the file. */
        attachmentId: z.optional(id).catch(undefined),
      }),
    ),
    needsDecision: z.boolean(),
    decisionState: z.optional(z.enum(["open", "resolved"])),
    options: z.optional(z.array(text())),
    optionDetails: z.optional(z.array(z.nullable(text()))),
    chosenOption: z.optional(text()),
    resolvedByMessageId: z.optional(id),
    reactions: z.optional(
      z.array(
        z.object({
          emoji: text(256),
          authorId: id,
          authorKind: z.enum(["human", "agent"]),
          authorDisplayName: z.string().max(256),
          atMs: count,
        }),
      ),
    ),
    /** Set once the relay deleted the message. Its body is then empty. A malformed one reads as absent. */
    deletedAtMs: z.optional(count).catch(undefined),
  })
  // A message asks a decision exactly when it has a decision's state, and explains each option or none.
  .refine(
    (message) =>
      message.needsDecision === (message.decisionState !== undefined) &&
      (message.optionDetails === undefined ||
        message.optionDetails.length === (message.options?.length ?? 0)),
  );

/** The most blocks of a thread's messages a phone may say it holds. */
export const PHONE_THREAD_BLOCKS_MAX = 512;
const BlockTag = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** Tags a phone sends. Their number is checked first, so a request with too many costs no more than that. */
const knownTags = (max: number) => z.array(z.unknown()).min(1).max(max).pipe(z.array(BlockTag));
/** The blocks a phone holds, by the tags the server gave them, oldest first. */
export const PhoneThreadKnown = knownTags(PHONE_THREAD_BLOCKS_MAX);
/** A thread's messages in blocks of `size`, oldest first with the last one short, each tagged by its content. */
export const ThreadBlocks = z.object({
  size: z.int().min(1),
  tags: z.array(BlockTag).max(PHONE_THREAD_BLOCKS_MAX),
});

/** The most blocks of the file list a phone may say it holds. */
export const PHONE_FILE_BLOCKS_MAX = 2048;
const BlockSize = z.int().min(1);
/** The blocks of the file list a phone holds, by the size and the tags the server gave them, in the list's order. */
export const PhoneFilesKnown = z.strictObject({
  size: BlockSize,
  tags: knownTags(PHONE_FILE_BLOCKS_MAX),
});
export type PhoneFilesKnown = z.output<typeof PhoneFilesKnown>;
const ListedFile = z.object({ path: text(), objectId: text(256) });

/** The most work references one phone read resolves. */
export const PHONE_WORK_REFERENCE_BATCH = 64;

/** The most records of one table that one phone read looks up by ID. */
export const PHONE_RECORD_BATCH = 50;

/**
 * Who made a file's latest change, as the server recorded it. `yours` is an agent working for the reader. An agent or
 * automation whose name wasn't recorded has none.
 */
const FileChangeBy = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("you") }),
  z.object({ kind: z.literal("person"), name: text(1024) }),
  z.object({
    kind: z.literal("agent"),
    name: text(1024).optional(),
    yours: z.literal(true).optional(),
  }),
  z.object({ kind: z.literal("automation"), name: text(1024).optional() }),
  z.object({ kind: z.literal("link") }),
]);
/**
 * A placed file's latest change. `id` is only for telling whether it is the one seen before. `by` is absent when the
 * author wasn't recorded, or was several, and reads as absent when a newer server names a kind this phone doesn't know.
 */
const FileChange = z.object({ id, by: z.optional(FileChangeBy).catch(undefined) });
export type FileChange = z.output<typeof FileChange>;

/** The most changes one `fileChanges` read lists. */
export const PHONE_FILE_CHANGES_MAX = 50;
/** The most text it sends for each of the two versions it compares, in bytes. */
export const PHONE_FILE_CHANGES_TEXT_MAX_BYTES = 512 * 1024;
/**
 * One saved change to a file. `by` lists everyone it names, with null for each one that wasn't recorded, or that a newer
 * server names in a way this phone doesn't know. `atMs` is the clock of the computer that saved it: display only.
 */
const RecordedChange = z.object({
  id,
  atMs: count,
  by: z.array(z.nullable(FileChangeBy).catch(null)),
});
/**
 * The file's text then and now, or why it can't be compared: dohc draws no comparison for its kind, one of the two is
 * too large, isn't text, or wasn't kept.
 */
const FileComparison = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("text"), before: z.string(), after: z.string() }),
    z.object({ kind: z.literal("unsupported") }),
    z.object({ kind: z.literal("too-large"), limitBytes: count, actualBytes: count }),
    z.object({ kind: z.literal("binary") }),
    z.object({ kind: z.literal("not-kept") }),
  ])
  .catch({ kind: "unsupported" });
export type FileComparison = z.output<typeof FileComparison>;

/**
 * Where a work reference, `@[work:REF]`, opens on the phone: a file by its path, a document Collection by its folder,
 * a transactional Collection's table, a thread at a message, or a chat it names but the phone can't open by reference.
 * Canvas reads can also return a runnable owner app or a single record and include file identity and latest change,
 * or the table name. Older phones treat a record destination as unavailable.
 * A malformed one reads as one the reader can't reach.
 */
const WorkDestination = z
  .nullable(
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("file"),
        path: text(),
        objectId: id.optional(),
        /** The save the file holds now. An older server sends `change` instead, which could name one it never took. */
        currentChange: z.optional(FileChange).catch(undefined),
      }),
      AppVersion.extend({
        kind: z.literal("app"),
        approved: z.literal(true),
        audience: z.literal("owner"),
      }),
      z.object({ kind: z.literal("documentCollection"), path: text() }),
      z.object({
        kind: z.literal("collection"),
        datasetId: text(64),
        tableId: id,
        name: text(1024).optional(),
      }),
      z.object({
        kind: z.literal("record"),
        datasetId: text(64),
        tableId: id,
        name: text(1024),
        recordId: WorkRecordId,
      }),
      z.object({ kind: z.literal("thread"), threadId: id, messageId: z.optional(id) }),
      z.object({ kind: z.literal("chat") }),
    ]),
  )
  .catch(null);
export type WorkDestination = z.output<typeof WorkDestination>;

/** `GET /sync/account/open-questions`, less its `ok`: across the workspaces that show on the phone. */
export {
  OPEN_QUESTIONS_MAX as PHONE_OPEN_QUESTIONS_MAX,
  OpenQuestion,
  OpenQuestions,
} from "./openQuestions";

/** How many people a page people read names, few enough to show whole on a small screen in large text. */
export const PHONE_PAGE_PEOPLE_MAX = 5;

/** How many threads one `groupsFull` may ask for by ID. A phone behind by more reads them all. */
export const PHONE_CHAT_THREADS_MAX = 100;

export const PHONE_READS = {
  listFiles: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      files: z.array(ListedFile),
      /** The list stays right until the feed reports a file added, moved or removed. Absent when it might not. */
      settled: z.optional(z.literal(true)),
      /** `files` in blocks of `counts` files each, tagged by content. Absent on an older server, which takes no `known`. */
      blocks: z
        .optional(
          z.object({
            size: BlockSize,
            tags: z.array(BlockTag).max(PHONE_FILE_BLOCKS_MAX),
            counts: z.array(z.int().min(1)),
          }),
        )
        .catch(undefined),
    }),
    z.object({ ok: z.literal(false), reason: z.string() }),
  ]),
  /** The op `listFiles` asked with `known`: each block, as its place in `known` or, when not there, whole. */
  listFilesChanges: z.object({
    ok: z.literal(true),
    size: BlockSize,
    /** The files in the whole list, which the phone's must come to. */
    total: count,
    changed: z
      .array(z.union([count, z.object({ tag: BlockTag, files: z.array(ListedFile).min(1) })]))
      .max(PHONE_FILE_BLOCKS_MAX),
    settled: z.optional(z.literal(true)),
  }),
  readText: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), path: text(), text: z.string() }),
    refused("binary", "too-large"),
  ]),
  apps: z.object({
    apps: z.array(AppVersion),
    nextCursor: z.nullable(PublicationId),
    /** The owner's apps one of their computers couldn't send to their phones. A malformed list reads as none. */
    unsent: z.optional(z.array(z.object({ appRoot: text() }))).catch(undefined),
  }),
  collections: z.object({
    collections: z.array(CollectionListItem),
    nextCursor: z.nullable(text(64)),
  }),
  documentCollections: z.object({
    ok: z.literal(true),
    collections: z.array(DocumentCollectionSummary),
    nextPath: z.optional(z.nullable(text(1024))),
  }),
  /** Where each asked record ID's record is, by ID; an ID with no record, or a hidden one, is left out. */
  documentRecordLinks: z.object({
    ok: z.literal(true),
    links: z.record(z.string(), z.object({ path: text(1024), title: text(1024) })),
  }),
  groupsFull: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      groups: z.array(
        z.object({
          id,
          name: text(500),
          kind: GroupKind,
          // Each of these reads as absent when it is null or malformed, and `archived` when it isn't `true`.
          channelWireId: z.optional(z.nullable(id)).catch(undefined),
          type: z.optional(z.enum(["posts", "chat", "both"])).catch(undefined),
          fileFolder: z.optional(z.nullable(z.string())).catch(undefined),
          archived: z.optional(z.literal(true)).catch(undefined),
          /** Every thread the Group has, though a read that asks for some by ID lists only those in `threads`. */
          threadCount: z.optional(count).catch(undefined),
          threads: z.array(
            z.object({
              id,
              title,
              /** Absent on an older server's threads. */
              lane: z.optional(Lane),
              unreadCount: count,
              messageCount: count,
            }),
          ),
        }),
      ),
    }),
    failed,
  ]),
  // `chatStream` and `chatThread` are both the op `chat`: asked for a group, it answers its stream, and asked for a
  // thread, the thread.
  chatStream: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      stream: z.object({
        group: z.object({ id, name: text(500), kind: GroupKind }),
        items: z.array(
          z.object({
            position: StreamPosition,
            message: ChatMessage,
            // A post's replies. A malformed one, or a malformed field of it, reads as absent.
            post: z
              .optional(
                z.object({
                  replyCount: z.optional(count).catch(undefined),
                  lastReplyAtMs: z.optional(count).catch(undefined),
                }),
              )
              .catch(undefined),
          }),
        ),
        readPosition: z.nullable(StreamPosition),
      }),
    }),
    refused("missing"),
  ]),
  chatThread: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      thread: z.object({ id, title }),
      messages: z.array(ChatMessage),
      /** Absent on an older server, which takes no `known`. A malformed one reads as absent. */
      blocks: z.optional(ThreadBlocks).catch(undefined),
    }),
    refused("missing"),
  ]),
  /** The op `chat` asked for a thread with `known`: each block, as its place in `known` or, when not there, whole. */
  chatThreadChanges: z.object({
    ok: z.literal(true),
    thread: z.object({ id, title }),
    size: z.int().min(1),
    /** The messages in the whole thread, which the phone's must come to. */
    total: count,
    changed: z
      .array(z.union([count, z.object({ tag: BlockTag, messages: z.array(ChatMessage) })]))
      .max(PHONE_THREAD_BLOCKS_MAX),
  }),
  fileChats: z.discriminatedUnion("ok", [FileChats.extend({ ok: z.literal(true) }), failed]),
  /** Each asked reference's destination, or null for one that's missing, deleted, elsewhere or out of reach alike. */
  workReferences: z.object({
    ok: z.literal(true),
    references: z.record(z.string().regex(/^[A-Za-z0-9_-]{43}$/), WorkDestination),
  }),
  /**
   * Every save of one file, at `path` now, since the change the phone last showed, newest first. `more` says the list
   * leaves some out, and `clashed` that the file may not have taken every one of them. `since` is when the version it
   * had then was saved, or null when the server can't tell which that was, and then only the latest change is listed.
   */
  fileChanges: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      path: text(),
      since: z.nullable(z.object({ atMs: count })),
      changes: z.array(RecordedChange).max(PHONE_FILE_CHANGES_MAX),
      more: z.boolean(),
      clashed: z.boolean(),
      /** The file's path then, when it was another one. */
      renamedFrom: z.optional(text()),
      comparison: FileComparison,
    }),
    refused("missing"),
  ]),
  /** The people who have a page open to edit, less the owner. A null name has none to show. */
  pagePeople: z.object({
    ok: z.literal(true),
    people: z.array(z.object({ name: z.nullable(text(256)) })).max(PHONE_PAGE_PEOPLE_MAX),
    /** How many more have it open than are named. */
    more: count,
  }),
  documentRead: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), markdown: z.string(), objectId: z.optional(id) }),
    refused("missing", "too-large"),
  ]),
};

export type PhoneReadName = keyof typeof PHONE_READS;

/** The relay's answer to a phone read, unchanged. It fails to typecheck when it doesn't fit the read's schema. */
export const phoneWire = <N extends PhoneReadName, V extends z.input<(typeof PHONE_READS)[N]>>(
  _name: N,
  value: V,
): V => value;
