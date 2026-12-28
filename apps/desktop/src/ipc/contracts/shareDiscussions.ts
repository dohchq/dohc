import { normalizeShareDiscussionBody } from "@dohc/security-contract/share-discussion";
import { z } from "zod";
import { OPAQUE_ID, WORKSPACE_ID } from "./fields";

const RELAY_SHARE_DISCUSSION_CURSOR = z
  .string()
  .min(1)
  .max(1_024)
  .regex(/^[A-Za-z0-9_-]+$/u, "discussion cursor must be base64url");
const RELAY_SHARE_DISCUSSION_HANDLE = z.string().min(1).max(512);
const RELAY_SHARE_DISCUSSION_DISPLAY_NAME = z.string().min(1).max(512);
const RELAY_SHARE_DISCUSSION_BODY = z.string().superRefine((body, ctx) => {
  if (normalizeShareDiscussionBody(body) !== null) return;
  ctx.addIssue({
    code: "custom",
    message: "discussion body exceeds the relay limit",
  });
});
const RELAY_SHARE_DISCUSSION_IDEMPOTENCY_KEY = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\x20-\x7e]+$/u, "idempotency key must be printable ASCII");

const RelayShareDiscussionNamedAuthor = z
  .object({
    kind: z.literal("named"),
    displayName: RELAY_SHARE_DISCUSSION_DISPLAY_NAME,
  })
  .strict();
const RelayShareDiscussionLinkAuthor = z
  .object({
    kind: z.literal("link"),
    displayName: RELAY_SHARE_DISCUSSION_DISPLAY_NAME,
    unverified: z.literal(true),
  })
  .strict();
const RelayShareDiscussionLinkModeration = z
  .object({
    linkGrantId: RELAY_SHARE_DISCUSSION_HANDLE,
    linkPrincipalId: RELAY_SHARE_DISCUSSION_HANDLE,
    blocked: z.boolean(),
  })
  .strict();
const RelayShareDiscussionMessageBase = {
  messageId: RELAY_SHARE_DISCUSSION_HANDLE,
  createdAtMs: z.number().int().nonnegative(),
};

export const RelayShareDiscussionMessage = z.union([
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(false),
      body: RELAY_SHARE_DISCUSSION_BODY,
      author: RelayShareDiscussionNamedAuthor,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(false),
      body: RELAY_SHARE_DISCUSSION_BODY,
      author: RelayShareDiscussionLinkAuthor,
      moderation: RelayShareDiscussionLinkModeration,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(true),
      author: RelayShareDiscussionNamedAuthor,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(true),
      author: RelayShareDiscussionLinkAuthor,
      moderation: RelayShareDiscussionLinkModeration,
    })
    .strict(),
]);
export type RelayShareDiscussionMessage = z.infer<typeof RelayShareDiscussionMessage>;

export const ListRelayShareDiscussionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    direction: z.literal("newest-first"),
    cursor: RELAY_SHARE_DISCUSSION_CURSOR.optional(),
  })
  .strict();
export type ListRelayShareDiscussionPayload = z.infer<typeof ListRelayShareDiscussionPayload>;

export const ListRelayShareDiscussionResult = z
  .object({
    activityRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    linkCommentsPaused: z.boolean(),
    messages: z.array(RelayShareDiscussionMessage).max(100),
    nextCursor: RELAY_SHARE_DISCUSSION_CURSOR.nullable(),
  })
  .strict();
export type ListRelayShareDiscussionResult = z.infer<typeof ListRelayShareDiscussionResult>;

export const RelayShareDiscussionPageResponse = ListRelayShareDiscussionResult.extend({
  ok: z.literal(true),
}).strict();

const RelayShareDiscussionActivityPrincipal = z
  .object({
    principalId: RELAY_SHARE_DISCUSSION_HANDLE,
    blocked: z.boolean(),
  })
  .strict();

export const PollRelayShareDiscussionActivityPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    hold: z.number().int().min(0).max(30_000),
    limit: z.number().int().min(1).max(100),
    pollId: z.uuid(),
  })
  .strict();
export type PollRelayShareDiscussionActivityPayload = z.infer<
  typeof PollRelayShareDiscussionActivityPayload
>;

const RelayShareDiscussionActivityResultShape = {
  latestRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cursorRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  hasMore: z.boolean(),
  messages: z.array(RelayShareDiscussionMessage).max(100),
  principals: z.array(RelayShareDiscussionActivityPrincipal).max(100),
  linkCommentsPaused: z.boolean(),
};

function relayShareDiscussionActivityCursorMatchesProgress(result: {
  latestRevision: number;
  cursorRevision: number;
  hasMore: boolean;
}): boolean {
  return result.hasMore
    ? result.cursorRevision < result.latestRevision
    : result.cursorRevision === result.latestRevision;
}

const RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE = {
  message: "activity cursor must match the progress flag",
  path: ["cursorRevision"],
};

export const PollRelayShareDiscussionActivityResult = z
  .object(RelayShareDiscussionActivityResultShape)
  .strict()
  .refine(
    relayShareDiscussionActivityCursorMatchesProgress,
    RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE,
  );
export type PollRelayShareDiscussionActivityResult = z.infer<
  typeof PollRelayShareDiscussionActivityResult
>;

export const RelayShareDiscussionActivityResponse = z
  .object({ ok: z.literal(true), ...RelayShareDiscussionActivityResultShape })
  .strict()
  .refine(
    relayShareDiscussionActivityCursorMatchesProgress,
    RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE,
  );

export const CancelRelayShareDiscussionActivityPayload = z.object({ pollId: z.uuid() }).strict();
export type CancelRelayShareDiscussionActivityPayload = z.infer<
  typeof CancelRelayShareDiscussionActivityPayload
>;

export const AppendRelayShareDiscussionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    body: RELAY_SHARE_DISCUSSION_BODY,
    idempotencyKey: RELAY_SHARE_DISCUSSION_IDEMPOTENCY_KEY,
  })
  .strict();
export type AppendRelayShareDiscussionPayload = z.infer<typeof AppendRelayShareDiscussionPayload>;

export const AppendRelayShareDiscussionResult = z
  .object({ message: RelayShareDiscussionMessage })
  .strict();
export type AppendRelayShareDiscussionResult = z.infer<typeof AppendRelayShareDiscussionResult>;

export const RelayShareDiscussionAppendResponse = AppendRelayShareDiscussionResult.extend({
  ok: z.literal(true),
}).strict();

export const RelayShareDiscussionTargetPayload = z
  .object({ workspaceId: WORKSPACE_ID, shareId: OPAQUE_ID })
  .strict();

export const DeleteRelayShareDiscussionMessagePayload = RelayShareDiscussionTargetPayload.extend({
  messageId: RELAY_SHARE_DISCUSSION_HANDLE,
});
export type DeleteRelayShareDiscussionMessagePayload = z.infer<
  typeof DeleteRelayShareDiscussionMessagePayload
>;

export const BlockRelayShareDiscussionPrincipalPayload = RelayShareDiscussionTargetPayload.extend({
  principalId: RELAY_SHARE_DISCUSSION_HANDLE,
});
export type BlockRelayShareDiscussionPrincipalPayload = z.infer<
  typeof BlockRelayShareDiscussionPrincipalPayload
>;

const RelayShareDiscussionDeleteTombstone = z
  .object({
    messageId: RELAY_SHARE_DISCUSSION_HANDLE,
    createdAtMs: z.number().int().nonnegative(),
    deleted: z.literal(true),
  })
  .strict();

export const DeleteRelayShareDiscussionMessageResult = z
  .object({ message: RelayShareDiscussionDeleteTombstone })
  .strict();
export type DeleteRelayShareDiscussionMessageResult = z.infer<
  typeof DeleteRelayShareDiscussionMessageResult
>;

export const RelayShareDiscussionDeleteResponse = DeleteRelayShareDiscussionMessageResult.extend({
  ok: z.literal(true),
}).strict();

export const BlockRelayShareDiscussionPrincipalResult = z
  .object({ blocked: z.literal(true) })
  .strict();
export type BlockRelayShareDiscussionPrincipalResult = z.infer<
  typeof BlockRelayShareDiscussionPrincipalResult
>;

export const UnblockRelayShareDiscussionPrincipalResult = z
  .object({ blocked: z.literal(false) })
  .strict();
export type UnblockRelayShareDiscussionPrincipalResult = z.infer<
  typeof UnblockRelayShareDiscussionPrincipalResult
>;

export const RelayShareDiscussionBlockResponse = z
  .object({ ok: z.literal(true), blocked: z.boolean() })
  .strict();

export const PauseRelayShareDiscussionResult = z
  .object({ linkCommentsPaused: z.literal(true) })
  .strict();
export type PauseRelayShareDiscussionResult = z.infer<typeof PauseRelayShareDiscussionResult>;

export const ResumeRelayShareDiscussionResult = z
  .object({ linkCommentsPaused: z.literal(false) })
  .strict();
export type ResumeRelayShareDiscussionResult = z.infer<typeof ResumeRelayShareDiscussionResult>;

export const RelayShareDiscussionPauseResponse = z
  .object({ ok: z.literal(true), linkCommentsPaused: z.boolean() })
  .strict();
