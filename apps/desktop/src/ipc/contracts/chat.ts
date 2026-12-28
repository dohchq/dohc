import { ChatFileMentionEntry } from "@dohc/workspace-contracts/chat-file-mentions";
import { CHAT_WORK_STATUSES, isWorkUrl } from "@dohc/workspace-contracts/chat-work";
import { EMOJI_GRAPHEME_PATTERN, nameByteLength } from "@dohc/workspace-contracts/names";
import { HomeOpenQuestions } from "@dohc/workspace-contracts/open-questions";
import { z } from "zod";
import { AgentModel } from "../../agents/agentToolCatalog";
import { AgentId } from "../../settings/userSettings";
import {
  ActorPresentation,
  OPAQUE_ID,
  PATH_STRING,
  PERSONAL_AGENT_ID,
  SAFE_RELATIVE_PATH,
  WORKSPACE_ID,
  WorkspaceIdPayload,
} from "./fields";

const newChatId = (kind: "message" | "thread") =>
  z
    .string()
    .regex(new RegExp(`^${kind}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`));
const SESSION_STAMP = z.string().min(1).max(1024).nullable();
const CHAT_CHANNEL_SLUG = z
  .string()
  .min(1)
  .refine((value) => nameByteLength(value) <= 200);

export const CHAT_FILE_REFERENCES_MAX = 20;

// Linked Chats: per-file Chats stored in
// the engine, linked to the file's stable engine object id so the link
// survives renames. The renderer never supplies identity — main derives the
// author for every sent message.
// Chat writes validate normalized UTF-8 bytes in the main process.
const CHAT_BODY = z.string().min(1);
const CHAT_HEADING_TEXT = z.string().trim().min(1).max(300);
const CHAT_HEADING_ANCHOR = z.string().trim().min(1).max(400);

export const ChatThreadRecord = z.object({
  id: OPAQUE_ID,
  title: z.string().min(1).max(200),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  quote: z.string().min(1).optional(),
});
export type ChatThreadRecord = z.infer<typeof ChatThreadRecord>;

export const ChatAttachmentRecord = z
  .object({
    attachmentId: OPAQUE_ID,
    threadId: OPAQUE_ID,
    messageId: OPAQUE_ID,
    targetKind: z.literal("file"),
    objectId: OPAQUE_ID.optional(),
    pathHint: PATH_STRING.optional(),
    headingText: CHAT_HEADING_TEXT.optional(),
    headingAnchor: CHAT_HEADING_ANCHOR.optional(),
    headingOccurrence: z.number().int().nonnegative().optional(),
    createdAtMs: z.number(),
  })
  .superRefine((attachment, ctx) => {
    if (attachment.headingOccurrence !== undefined && !attachment.headingAnchor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headingOccurrence"],
        message: "heading occurrence requires a heading anchor",
      });
    }
  });
export type ChatAttachmentRecord = z.infer<typeof ChatAttachmentRecord>;

// Renderer references paths/headings; main resolves them to stable engine
// object ids and validates the heading against the current canonical file.
// Identity and authorization never cross this renderer boundary.
export const ChatFileReferenceInput = z
  .object({
    path: PATH_STRING,
    headingAnchor: CHAT_HEADING_ANCHOR.optional(),
    headingOccurrence: z.number().int().nonnegative().optional(),
  })
  .superRefine((reference, ctx) => {
    if (reference.headingOccurrence !== undefined && !reference.headingAnchor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headingOccurrence"],
        message: "heading occurrence requires a heading anchor",
      });
    }
  });
export type ChatFileReferenceInput = z.infer<typeof ChatFileReferenceInput>;

// Messages and their authors as the renderer shows them. Only the automation
// executor in main writes an automation's message, and only the relay writes a
// link holder's; the renderer never sends either.
const CHAT_MESSAGE_AUTHOR_KIND = z.enum(["human", "agent", "automation", "link"]);
// Which automation wrote a message, when it ran on this computer, and
// where its Collection is now: null once this computer no longer has it.
const CHAT_MESSAGE_AUTOMATION = z.object({
  automationId: z.string().min(1).max(1024),
  collectionPath: SAFE_RELATIVE_PATH.nullable(),
});

// What an agent's client reported about itself: product, version, and the
// model the agent stated. dohc shows it as reported and never fills it in.
const REPORTED_AGENT_PART = z.string().min(1).max(64);
export const ChatReportedAgentRecord = z.object({
  product: REPORTED_AGENT_PART.optional(),
  version: REPORTED_AGENT_PART.optional(),
  model: REPORTED_AGENT_PART.optional(),
});
export type ChatReportedAgentRecord = z.infer<typeof ChatReportedAgentRecord>;

// What an agent reported about work it does outside dohc: where the work
// stands, and a web link to it. dohc shows both only as reported.
const ChatWorkReportRecord = z.object({
  status: z.enum(CHAT_WORK_STATUSES),
  url: z.string().refine(isWorkUrl).optional(),
});
// A thread's Work card: its newest work report, and the agent that wrote it.
export const ChatThreadWorkRecord = ChatWorkReportRecord.extend({
  messageId: OPAQUE_ID,
  authorDisplayName: z.string().min(1).max(200),
  authorOwnerDisplayName: z.string().min(1).max(200).optional(),
  reportedAtMs: z.number(),
});
export type ChatThreadWorkRecord = z.infer<typeof ChatThreadWorkRecord>;

export const ChatMessageRecord = z
  .object({
    id: OPAQUE_ID,
    threadId: OPAQUE_ID,
    presentation: ActorPresentation,
    authorKind: CHAT_MESSAGE_AUTHOR_KIND,
    // A link author that is an agent, signed in with the link.
    linkAgent: z.literal(true).optional(),
    authorDisplayName: z.string().min(1).max(200),
    authorOwnerDisplayName: z.string().min(1).max(200).optional(),
    authorUserId: z.string().min(1).max(256).optional(),
    authorReported: ChatReportedAgentRecord.optional(),
    work: ChatWorkReportRecord.optional(),
    // The agent in Settings that wrote it, which only main records, or the
    // personal agent the relay names on its post.
    authorAgentId: z.union([AgentId, z.string().regex(PERSONAL_AGENT_ID)]).optional(),
    parentMessageId: OPAQUE_ID.optional(),
    origin: z.enum(["cli", "app"]).optional(),
    // Empty once the relay deleted the message.
    body: z.string(),
    createdAtMs: z.number(),
    automation: CHAT_MESSAGE_AUTOMATION.optional(),
    // Optional on the wire so older fixtures and stored messages
    // remain compatible. Main includes the engine's authoritative array.
    attachments: z.array(ChatAttachmentRecord).optional(),
    // When the relay deleted the message. Its line shows only who wrote it and when.
    deletedAtMs: z.number().int().optional(),
    // Where this person's own post in a received canvas's Room stands on this
    // device, until it's sent. See workspaces/linkedRoomPosts.ts.
    delivery: z.enum(["waiting", "unanswered", "not-sent", "withheld", "refused"]).optional(),
  })
  .refine((message) => message.body !== "" || message.deletedAtMs !== undefined, {
    message: "Only a deleted message has an empty body.",
  });
export type ChatMessageRecord = z.infer<typeof ChatMessageRecord>;

export const ChatFileMentionRecord = ChatFileMentionEntry;
export type ChatFileMentionRecord = z.infer<typeof ChatFileMentionRecord>;

const CHAT_BOOKMARK_RECORD_BASE = z.object({
  bookmarkId: OPAQUE_ID,
  mode: z.enum(["live", "snapshot"]),
  destinationPath: PATH_STRING,
  state: z.enum(["active", "archived"]),
  projectionState: z.enum(["pending", "ready", "failed", "stale"]),
  generation: z.number().int().nonnegative(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});

export const ChatBookmarkRecord = z
  .discriminatedUnion("targetKind", [
    CHAT_BOOKMARK_RECORD_BASE.extend({
      targetKind: z.literal("thread"),
      targetId: OPAQUE_ID,
      threadId: OPAQUE_ID,
      messageId: z.undefined().optional(),
    }),
    CHAT_BOOKMARK_RECORD_BASE.extend({
      targetKind: z.literal("message"),
      targetId: OPAQUE_ID,
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ])
  .superRefine((bookmark, ctx) => {
    const canonicalTargetId =
      bookmark.targetKind === "thread" ? bookmark.threadId : bookmark.messageId;
    if (bookmark.targetId !== canonicalTargetId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetId"],
        message: `bookmark targetId must match its ${bookmark.targetKind} id`,
      });
    }
  });
export type ChatBookmarkRecord = z.infer<typeof ChatBookmarkRecord>;

export const ListChatBookmarksPayload = WorkspaceIdPayload;
export type ListChatBookmarksPayload = z.infer<typeof ListChatBookmarksPayload>;
export const ListChatBookmarksResult = z.object({
  bookmarks: z.array(ChatBookmarkRecord).max(5000),
});
export type ListChatBookmarksResult = z.infer<typeof ListChatBookmarksResult>;

export const SaveChatBookmarkPayload = z.object({
  workspaceId: WORKSPACE_ID,
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("thread"), threadId: OPAQUE_ID }),
    z.object({
      kind: z.literal("message"),
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ]),
  mode: z.enum(["live", "snapshot"]).default("live"),
});
export type SaveChatBookmarkPayload = z.infer<typeof SaveChatBookmarkPayload>;
export const SaveChatBookmarkResult = z.object({ bookmark: ChatBookmarkRecord });
export type SaveChatBookmarkResult = z.infer<typeof SaveChatBookmarkResult>;

export const ArchiveChatBookmarkPayload = z.object({
  workspaceId: WORKSPACE_ID,
  bookmarkId: OPAQUE_ID,
});
export type ArchiveChatBookmarkPayload = z.infer<typeof ArchiveChatBookmarkPayload>;
export const ArchiveChatBookmarkResult = z.object({ bookmark: ChatBookmarkRecord });
export type ArchiveChatBookmarkResult = z.infer<typeof ArchiveChatBookmarkResult>;

export const ListFileChatsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});

export const ListFileChatsResult = z.object({
  // null when the engine does not own the file (yet) — the rail explains
  // rather than failing.
  fileObjectId: OPAQUE_ID.nullable(),
  threads: z.array(ChatThreadRecord),
});

// Main classifies the daemon's typed refusal before Electron turns a rejected
// invoke into a message-only Error. The renderer receives this closed result,
// so retry behavior never depends on user-facing daemon copy.
export const ListFileChatsResponse = z.union([
  ListFileChatsResult,
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);

// A comment starts its file's chat untitled: the chat shows its first
// message's first line, so a delete of that message takes the words with it.
export const CreateFileChatPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});

export const CreateFileChatResult = z.object({
  thread: ChatThreadRecord,
});

export const ListChatMessagesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});

export const ListChatMessagesResult = z.object({
  messages: z.array(ChatMessageRecord),
});

export const GetChatThreadRevisionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});

export const GetChatThreadRevisionResult = z.object({
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const CHAT_RESOLVES_MAX = 50;

export const ChatResolveTarget = z.object({
  messageId: OPAQUE_ID,
  chosenOption: z.string().min(1).max(200).optional(),
});
export type ChatResolveTarget = z.infer<typeof ChatResolveTarget>;

export const ChatResolveFailure = z.object({
  messageId: OPAQUE_ID,
  failure: z.string(),
});

export const SendChatMessagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  messageId: newChatId("message").optional(),
  sessionKey: SESSION_STAMP.optional(),
  parentMessageId: OPAQUE_ID.optional(),
  body: CHAT_BODY,
  needsDecision: z.boolean().optional(),
  // A poll's choices. Implies needsDecision. The engine normalizes them.
  options: z.array(z.string().max(200)).max(12).optional(),
  fileReferences: z.array(ChatFileReferenceInput).max(CHAT_FILE_REFERENCES_MAX).optional(),
  // The questions or polls this message answers, and each chosen option if picked.
  resolves: z
    .array(ChatResolveTarget)
    .min(1)
    .superRefine((targets, ctx) => {
      if (targets.length > CHAT_RESOLVES_MAX) {
        ctx.addIssue({
          code: "custom",
          message: `A message can answer at most ${CHAT_RESOLVES_MAX} questions (got ${targets.length}).`,
        });
      }
    })
    .optional(),
  // The model this computer's person picked for the run this message starts.
  // Main keeps it on this computer; the chat never holds it.
  targetAgentId: AgentId.optional(),
  agentModel: AgentModel.optional(),
});
export type SendChatMessagePayload = z.infer<typeof SendChatMessagePayload>;

export const ChatDecisionRecord = z.object({
  threadId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  state: z.enum(["open", "resolved"]),
  resolvedByMessageId: OPAQUE_ID.optional(),
  atMs: z.number(),
  // A poll's choices, in order. Absent for a bare question.
  options: z.array(z.string().min(1).max(200)).max(12).optional(),
  // One explanation per choice, in the same order. Absent when the poll has none.
  optionDetails: z.array(z.string().min(1).max(300).nullable()).max(12).optional(),
  chosenOption: z.string().min(1).max(200).optional(),
});
export type ChatDecisionRecord = z.infer<typeof ChatDecisionRecord>;

// A message that saved, when a step after the save failed or the window's
// workspace changed. It names only the message this window wrote, so the
// window does not send it again and reloads the thread itself. It carries
// nothing main read after the save.
export const SavedChatMessage = z.object({
  message: z.object({ id: OPAQUE_ID, threadId: OPAQUE_ID }),
  failure: z.string(),
});

export const SendChatMessageResult = z.union([
  z.object({
    message: ChatMessageRecord,
    // The question or poll the message asked, read back after the write.
    // Absent when it asked none, or when that read failed.
    decision: ChatDecisionRecord.optional(),
    // The questions or polls the message answered. One another message resolved
    // first comes back as that message left it.
    resolved: z.array(ChatDecisionRecord).optional(),
    // Questions that stayed open after the reply landed, with why each failed.
    resolveFailures: z.array(ChatResolveFailure).optional(),
    // What the person should know of the saved message, such as an agent it didn't ask.
    notice: z.string().optional(),
  }),
  // As above, answers whose questions stayed open also name why.
  SavedChatMessage.extend({ resolveFailures: z.array(ChatResolveFailure).optional() }),
]);
export type SendChatMessageResult = z.infer<typeof SendChatMessageResult>;

// Marks a question or poll answered with a reply that already saved, after
// the answer failed. It posts nothing. The reply must be one this person
// wrote from a window on this device, in the question's thread.
export const ResolveChatDecisionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    threadId: OPAQUE_ID,
    // The question or poll.
    messageId: OPAQUE_ID,
    resolvedByMessageId: OPAQUE_ID,
    chosenOption: z.string().min(1).max(200).optional(),
  })
  .strict();

export const ResolveChatDecisionResult = z
  .object({
    resolved: ChatDecisionRecord,
  })
  .strict();

export const ListChatThreadDecisionsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});

export const ListChatThreadDecisionsResult = z.object({
  decisions: z.array(ChatDecisionRecord),
});

// The open questions this person's own agents asked in their own home, newest
// first. It works with no account and no network, and refuses a workspace
// received from someone else. It holds none of a question's words, so read each
// thread before showing one. Read it again on every WorkspaceActivityEvent for
// the workspace, and on one that names no workspace. An event that only names
// `paths` counts too: a moved file can hide or show its threads, and the engine
// can take the move in after the event that first reports it.
export const ListOpenQuestionsPayload = WorkspaceIdPayload;

export const ListOpenQuestionsResult = HomeOpenQuestions;
export type ListOpenQuestionsResult = z.infer<typeof ListOpenQuestionsResult>;

export const ListChatThreadAttachmentsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});

export const ListChatThreadAttachmentsResult = z.object({
  attachments: z.array(ChatAttachmentRecord),
});

export const ChatRunRecord = z.object({
  runId: OPAQUE_ID,
  threadId: OPAQUE_ID,
  triggerMessageId: OPAQUE_ID,
  command: z.string().min(1),
  startedAtMs: z.number(),
  endedAtMs: z.number().optional(),
  exitCode: z.number().int().optional(),
  logPath: PATH_STRING.optional(),
  // dohc removed the finished run's log after the time the settings file keeps it.
  logRemoved: z.literal(true).optional(),
});
export type ChatRunRecord = z.infer<typeof ChatRunRecord>;

export const ChatRunRecordsForThreadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ChatRunRecordsForThreadPayload = z.infer<typeof ChatRunRecordsForThreadPayload>;

export const ChatRunRecordsForThreadResult = z.object({
  runs: z
    .record(z.string(), ChatRunRecord)
    .describe(
      "Run records linked to messages from the thread's 200 most recent runs, newest first.",
    ),
});
export type ChatRunRecordsForThreadResult = z.infer<typeof ChatRunRecordsForThreadResult>;

// Reactions. A reaction is durable, commutative chat data — an
// emoji reaction by an author on a message. The renderer never supplies
// identity: main derives the reactor from the local user, exactly like a sent
// message. Emojis are short graphemes, never message bodies.
//
// This schema is the TRUST BOUNDARY for chat.reaction.set payloads — including
// future replicated writes from other peers.
// A length bound alone accepts URLs, profanity, and arbitrary ASCII text as an
// "emoji"; a hostile/buggy peer could inject those to render as reaction pills.
// So we validate the actual codepoints: a single emoji grapheme cluster — one
// pictographic (with optional variation selector / skin-tone modifier /
// keycap), a regional-indicator pair (flag), and ZWJ sequences thereof.
//
// Unicode property escapes (\p{…}) with the `u` flag are ES2018 and supported by
// every Node/Electron runtime this repo targets (tsconfig `target`/`lib` are
// ES2022), so `\p{Extended_Pictographic}` is safe here.
const CHAT_EMOJI = z
  .string()
  .min(1)
  .max(32)
  .regex(EMOJI_GRAPHEME_PATTERN, "must be a single emoji grapheme");

// One active reaction as the renderer paints it. The UI groups these by
// (messageId, emoji) into pills; `authorId` lets it mark the viewer's own.
export const ChatReactionRecord = z.object({
  reactionId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  threadId: OPAQUE_ID,
  emoji: CHAT_EMOJI,
  authorId: OPAQUE_ID,
  authorKind: z.enum(["human", "agent"]),
  authorDisplayName: z.string().min(1).max(200),
});
export type ChatReactionRecord = z.infer<typeof ChatReactionRecord>;

// Chats channels: workspace-wide Chats organized in
// channels, plus per-thread monotonic read cursors. Same gate as the file
// rail: every handler needs the workspace's engine capture.
const CHAT_CHANNEL_NAME_MAX = 80;

// Which files a message in a chat may link: any, none, or only files inside
// every one of the Group's shares. Each entry is one share's folders, and a
// share that serves no file has none. The send refuses what this refuses, and
// the composer offers only what it covers.
export const ChatFileLinkScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("any") }),
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("shared"),
    shares: z.array(z.array(PATH_STRING).max(100)).min(1).max(1000),
  }),
]);

export const ChatChannelRecord = z.object({
  id: OPAQUE_ID,
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  slug: CHAT_CHANNEL_SLUG,
  kind: z.enum(["channel", "dm", "agent"]),
  // The agent whose chat this is, on an agent's chat only.
  agentId: AgentId.optional(),
  // What the group holds and why it exists. Older fixtures omit them.
  type: z.enum(["posts", "chat", "both"]).optional(),
  purpose: z.string().max(200).optional(),
  folderPath: PATH_STRING.optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  threadCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  // The channel's cross-machine wire identity — what shared-channel
  // grants key on. Absent/null for channels with no recorded wire mapping.
  wireId: z.string().min(1).max(256).nullable().optional(),
  // What its messages may link, as the send reads it. The channel list always
  // sets it; a record built elsewhere may omit it.
  fileLinks: ChatFileLinkScope.optional(),
  // A canvas Room that a share of the canvas reaches, or whose sharing this
  // computer can't confirm now, so the owner's agent is off there.
  roomShared: z.literal(true).optional(),
});
export type ChatChannelRecord = z.infer<typeof ChatChannelRecord>;

export const ChannelThreadRecord = ChatThreadRecord.extend({
  channelId: OPAQUE_ID,
  messageCount: z.number().int().min(0),
  lastReadSequence: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  // Main always supplies the engine-derived count. Optionality keeps older
  // renderer fixtures and bridge consumers source-compatible.
  openDecisionCount: z.number().int().min(0).optional(),
  // The thread's Work card. Absent when no agent reported work in it.
  work: ChatThreadWorkRecord.optional(),
  // Feed-only opening-message data. Optional + nullable keeps older bridge
  // fixtures compatible while allowing an empty/corrupt legacy thread to be
  // represented without fabricating a message.
  openingMessage: z
    .object({
      id: OPAQUE_ID,
      presentation: ActorPresentation,
      authorKind: CHAT_MESSAGE_AUTHOR_KIND,
      linkAgent: z.literal(true).optional(),
      authorDisplayName: z.string().min(1).max(200),
      authorOwnerDisplayName: z.string().min(1).max(200).optional(),
      authorUserId: z.string().min(1).max(256).optional(),
      createdAtMs: z.number(),
      bodySnippet: z.string().max(500),
      automation: CHAT_MESSAGE_AUTOMATION.optional(),
      authorReported: ChatReportedAgentRecord.optional(),
      reactions: z.array(ChatReactionRecord),
      deletedAtMs: z.number().int().optional(),
    })
    .refine((message) => message.bodySnippet !== "" || message.deletedAtMs !== undefined, {
      message: "Only a deleted message has an empty snippet.",
    })
    .nullable()
    .optional(),
});
export type ChannelThreadRecord = z.infer<typeof ChannelThreadRecord>;

// A file-linked Chat as the Chats view lists it: the current path when the
// engine can resolve the stable object id, else the captured hint.
export const FileChatThreadRecord = ChatThreadRecord.extend({
  path: PATH_STRING.nullable(),
});
export type FileChatThreadRecord = z.infer<typeof FileChatThreadRecord>;

export const ListChatChannelsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  localOnly: z.boolean().optional(),
  omitFileThreads: z.boolean().optional(),
});

export const ListChatChannelsResult = z.object({
  // Partial-freshness marker, as in ChatFileMentionsPage.
  sharedChannelRowsUncovered: z.number().int().positive().optional(),
  channels: z.array(ChatChannelRecord),
  // The "Files" grouping: file-linked Chats listed read-only beside the
  // channels (they live in the file rail; the Chats view cross-links).
  fileThreads: z.array(FileChatThreadRecord),
});
export type ListChatChannelsResult = z.infer<typeof ListChatChannelsResult>;

// Each chat's unread count, read from this computer alone: no relay pass, so
// a tab strip can ask after every workspace change.
export const ListChatUnreadPayload = WorkspaceIdPayload;

export const ListChatUnreadResult = z.object({
  chats: z.array(
    z.object({
      channelId: z.string().min(1),
      kind: z.enum(["channel", "agent"]),
      agentId: z.string().min(1).optional(),
      unreadCount: z.number().int().min(0),
      title: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX).optional(),
      folderPath: PATH_STRING.optional(),
      activeRun: z.boolean().optional(),
      // What agents did in it in the last minute, and whether a thread the
      // person linked is working on its message or waits on them. Absent in a
      // received share.
      agentWork: z
        .object({
          runId: z.string().min(1).optional(),
          forwarded: z.boolean(),
          waiting: z.literal(true).optional(),
          lastRun: z
            .object({ id: z.string().min(1), finished: z.boolean(), endedAtMs: z.number() })
            .optional(),
          lastPost: z.object({ id: z.string().min(1), atMs: z.number() }).optional(),
        })
        .optional(),
    }),
  ),
});
export type ListChatUnreadResult = z.infer<typeof ListChatUnreadResult>;
export type ChatUnreadRow = ListChatUnreadResult["chats"][number];

const CHAT_FOLLOW_TARGET_KIND = z.enum(["person", "agent", "channel", "thread"]);
const CHAT_FOLLOW_STATE = z.enum(["following", "unfollowed"]);

const ChatFollowRecord = z.object({
  targetKind: CHAT_FOLLOW_TARGET_KIND,
  targetId: z.string().min(1).max(300),
  state: CHAT_FOLLOW_STATE,
  updatedAtMs: z.number(),
});
type ChatFollowRecord = z.infer<typeof ChatFollowRecord>;

export const ListChatFollowsPayload = WorkspaceIdPayload;
export type ListChatFollowsPayload = z.infer<typeof ListChatFollowsPayload>;
export const ListChatFollowsResult = z.object({
  follows: z.array(ChatFollowRecord).max(5000),
});
export type ListChatFollowsResult = z.infer<typeof ListChatFollowsResult>;

export const SetChatFollowPayload = z.object({
  workspaceId: WORKSPACE_ID,
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("channel"), channelId: OPAQUE_ID }),
    z.object({ kind: z.literal("thread"), threadId: OPAQUE_ID }),
    z.object({
      kind: z.literal("author"),
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ]),
  state: CHAT_FOLLOW_STATE,
});
export type SetChatFollowPayload = z.infer<typeof SetChatFollowPayload>;
export const SetChatFollowResult = z.object({ follow: ChatFollowRecord });
export type SetChatFollowResult = z.infer<typeof SetChatFollowResult>;

const ChatFeedChannelRecord = z.object({
  id: OPAQUE_ID,
  wireId: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  slug: CHAT_CHANNEL_SLUG,
  kind: z.enum(["channel", "dm", "agent"]),
});

export const ChatFeedItemRecord = z.object({
  message: ChatMessageRecord,
  thread: ChatThreadRecord,
  channel: ChatFeedChannelRecord.optional(),
  // Opaque, relay-verified identity used only to correlate persisted follow
  // state across this author's posts. It is never an email/display name.
  authorFollowTarget: z
    .object({
      targetKind: z.enum(["person", "agent"]),
      targetId: z.string().min(1).max(300),
    })
    .optional(),
  parentMessage: ChatMessageRecord.optional(),
  openingMessage: ChatMessageRecord.optional(),
  reactions: z.array(ChatReactionRecord),
  // Who the viewer is in this item's thread: the grant's account in a joined
  // channel, the owner elsewhere. The reactions are normalized to it, the
  // way listChatReactions does. Optional for older fixtures.
  viewerAuthorId: OPAQUE_ID.optional(),
  matchedBy: z.array(CHAT_FOLLOW_TARGET_KIND).max(4),
});
export type ChatFeedItemRecord = z.infer<typeof ChatFeedItemRecord>;

export const ListPersonalChatFeedPayload = z.object({
  workspaceId: WORKSPACE_ID,
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type ListPersonalChatFeedPayload = z.infer<typeof ListPersonalChatFeedPayload>;
export const ListPersonalChatFeedResult = z.object({
  // Partial-freshness marker, as in ChatFileMentionsPage.
  sharedChannelRowsUncovered: z.number().int().positive().optional(),
  items: z.array(ChatFeedItemRecord).max(50),
  nextCursor: z.string().max(1000).optional(),
  headCursor: z.string().max(1000).optional(),
});
export type ListPersonalChatFeedResult = z.infer<typeof ListPersonalChatFeedResult>;

export const MarkPersonalChatFeedSeenPayload = z.object({
  workspaceId: WORKSPACE_ID,
  headCursor: z.string().min(1).max(1000),
});
export type MarkPersonalChatFeedSeenPayload = z.infer<typeof MarkPersonalChatFeedSeenPayload>;

export const CreateChatChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  type: z.enum(["posts", "chat", "both"]).optional(),
  purpose: z.string().max(200).optional(),
  // The group's folder. When absent main derives it from the name.
  folderPath: PATH_STRING.optional(),
});

export const CreateChatChannelResult = z.object({
  channel: ChatChannelRecord,
});

export const ListChannelThreadsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  // The posts lane unless named.
  lane: z.enum(["posts", "chat"]).optional(),
});

export const ListChannelThreadsResult = z.object({
  threads: z.array(ChannelThreadRecord),
  // Main-derived, shared by every opening-message reaction summary in this
  // response. Optional for older callers/fixtures; main always supplies it.
  viewerAuthorId: OPAQUE_ID.optional(),
});

// The fast composer: body only, NO title. Untitled threads display their
// first-message snippet (the anti-forum rule) — main never asks for a title.
export const StartChannelThreadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  threadId: newChatId("thread").optional(),
  messageId: newChatId("message").optional(),
  sessionKey: SESSION_STAMP.optional(),
  body: CHAT_BODY,
  needsDecision: z.boolean().optional(),
  // A poll's choices. Implies needsDecision. The engine normalizes them.
  options: z.array(z.string().max(200)).max(12).optional(),
  lane: z.enum(["posts", "chat"]).optional(),
  fileReferences: z.array(ChatFileReferenceInput).max(CHAT_FILE_REFERENCES_MAX).optional(),
  // The model this computer's person picked for the run this message starts.
  // Main keeps it on this computer; the chat never holds it.
  targetAgentId: AgentId.optional(),
  agentModel: AgentModel.optional(),
});

export const StartChannelThreadResult = z.union([
  z.object({
    thread: ChannelThreadRecord,
    message: ChatMessageRecord,
    // Main derives this from the author identity used for the opening message.
    viewerAuthorId: OPAQUE_ID,
    // As on SendChatMessageResult: the opening message's question or poll.
    decision: ChatDecisionRecord.optional(),
    notice: z.string().optional(),
  }),
  // The opening message saved. Its threadId names the new thread.
  SavedChatMessage,
]);
export type StartChannelThreadResult = z.infer<typeof StartChannelThreadResult>;

export const MarkChatThreadReadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  // Monotonic: the store clamps to the thread's message count and never
  // moves the cursor backwards; the revision is server-owned.
  upToSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const MarkChatThreadReadResult = z.object({
  lastReadSequence: z.number().int().min(0),
  revision: z.number().int().min(0),
});

export const ListChatReactionsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});

export const ListChatReactionsResult = z.object({
  reactions: z.array(ChatReactionRecord),
  // The viewer's own reactor id (main-derived), so the renderer can highlight
  // "your" reactions and toggle them without ever learning another identity.
  viewerAuthorId: OPAQUE_ID,
});

// A file's comments in one read: each chat linked to the file, its messages,
// and the ✅ marks on its latest message, which resolve it.
export const FileCommentRecord = z.object({
  thread: ChatThreadRecord,
  messages: z.array(ChatMessageRecord),
  resolvedMarks: z.array(ChatReactionRecord),
  // The viewer's own reactor id for this chat (main-derived), as
  // listChatReactions gives it.
  viewerAuthorId: OPAQUE_ID,
});

// What alone stops this viewer's comment when the share's level takes
// comments: no account signed in, or another account than the one invited.
export const CommentBlockedBy = z.enum(["signed-out", "another-account"]);
export type CommentBlockedBy = z.infer<typeof CommentBlockedBy>;

export const ListFileCommentsResult = z.object({
  fileObjectId: OPAQUE_ID.nullable(),
  // Whether this viewer's comment on the file would be admitted now, which
  // also decides reply and resolve. Main and the relay check every write.
  canComment: z.boolean(),
  commentBlockedBy: CommentBlockedBy.optional(),
  comments: z.array(FileCommentRecord),
});

export const ListFileCommentsResponse = z.union([
  ListFileCommentsResult,
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);

export const SetChatReactionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  emoji: CHAT_EMOJI,
  // add or remove your reaction. The store is a set-membership CRDT: this is
  // the observed cell state, resolved by LWW-per-cell.
  state: z.enum(["added", "removed"]),
});

export const SetChatReactionResult = z.object({
  reaction: ChatReactionRecord.extend({ state: z.enum(["added", "removed"]) }),
  viewerAuthorId: OPAQUE_ID,
});
