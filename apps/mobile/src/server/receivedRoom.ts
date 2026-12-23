import { z } from "zod";
import { parse } from "./api";
import type { ServerClient } from "./client";
import { receivedCanvasPath } from "./receivedCanvases";

const sequence = z.number().int().nonnegative();
const messageId = z.string().min(1);
const page = z.object({
  ok: z.literal(true),
  /** A server from before phones could post doesn't send this. */
  canPost: z.boolean().default(false),
  olderCursor: sequence.nullable(),
  messages: z
    .array(
      z.object({
        messageId,
        relaySeq: sequence,
        authorDisplayName: z.string(),
        authorKind: z.enum(["human", "agent", "automation", "link"]),
        authorOwnerDisplayName: z.string().nullable(),
        linkAgent: z.boolean(),
        createdAtMs: sequence,
        body: z.string().nullable(),
        deletedAtMs: sequence.optional(),
      }),
    )
    .max(40),
});
const receipt = z.object({ ok: z.literal(true), messageId });
export type RoomPage = z.infer<typeof page>;
export type RoomPost = { id: string; body: string };

export function readRoom(
  client: ServerClient,
  id: string,
  before: number | null,
  signal: AbortSignal,
) {
  const path = receivedCanvasPath(id) + "/room" + (before === null ? "" : "?before=" + before);
  return client.send(
    "GET",
    path,
    (body) => {
      const result = parse(page, body);
      if (before !== null && result?.olderCursor != null && result.olderCursor >= before)
        return null;
      return result;
    },
    undefined,
    { signal },
  );
}

/** Takes no signal: only its sign-in's end cancels a message on its way. */
export function postRoom(client: ServerClient, id: string, draft: RoomPost) {
  return client.send(
    "POST",
    receivedCanvasPath(id) + "/room",
    (body) => parse(receipt, body),
    draft,
  );
}
