import { z } from "zod";
import { parse } from "./api";
import type { ServerClient } from "./client";
import { receivedCanvasPath } from "./receivedCanvases";

const sequence = z.number().int().nonnegative();
const messageId = z.string().min(1);
const page = z.object({
  ok: z.literal(true),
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
export type RoomPage = z.infer<typeof page>;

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
