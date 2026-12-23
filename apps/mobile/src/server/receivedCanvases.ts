import { z } from "zod";
import { parse, segment } from "./api";
import { ServerError, type ServerClient } from "./client";

const path = "/sync/account/received-canvases";
const shareId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const summary = z.object({
  shareId,
  sender: z.string().min(1),
  title: z.string().nullable(),
  access: z.enum(["view", "comment", "edit"]),
});
const page = z.object({
  ok: z.literal(true),
  canvases: z.array(summary).max(50),
  nextCursor: z.string().min(1).nullable(),
});
const opened = summary.extend({
  ok: z.literal(true),
  files: z.array(
    z.object({
      path: z.string().min(1),
      contentKind: z.enum(["text", "binary"]),
    }),
  ),
});

export type ReceivedCanvas = z.infer<typeof summary>;
export type OpenedCanvas = z.infer<typeof opened>;

export async function receivedCanvases(client: ServerClient, signal: AbortSignal) {
  const canvases: ReceivedCanvas[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const url: string = cursor ? path + "?cursor=" + encodeURIComponent(cursor) : path;
    const result = await client.send("GET", url, (body) => parse(page, body), undefined, {
      signal,
    });
    canvases.push(...result.canvases);
    cursor = result.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 999)) throw new ServerError("invalid");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return canvases;
}

export function openReceivedCanvas(client: ServerClient, id: string, signal: AbortSignal) {
  if (!shareId.safeParse(id).success) throw new ServerError("invalid");
  return client.send(
    "GET",
    path + "/" + segment(id),
    (body) => {
      const value = parse(opened, body);
      return value?.shareId === id ? value : null;
    },
    undefined,
    { signal },
  );
}
