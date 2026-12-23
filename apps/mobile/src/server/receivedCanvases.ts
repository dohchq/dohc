import { sharingWords } from "@dohc/interface-words/sharing";
import { z } from "zod";
import { parse, segment } from "./api";
import { ServerError, type ServerClient } from "./client";

export const receivedPath = "/sync/account/received-canvases";
const reference = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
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
      fileId: reference.optional(),
      revision: reference.optional(),
    }),
  ),
});

export type ReceivedCanvas = z.infer<typeof summary>;
export type OpenedCanvas = z.infer<typeof opened>;

export function previewLimitMessage(error: ServerError) {
  const detail = error.previewLimit;
  return detail?.unit === "files"
    ? sharingWords.canvasFileLimit(detail.atLeast, detail.limit)
    : sharingWords.tooManyFiles;
}

export async function receivedCanvases(client: ServerClient, signal: AbortSignal) {
  const canvases: ReceivedCanvas[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const url: string = cursor
      ? receivedPath + "?cursor=" + encodeURIComponent(cursor)
      : receivedPath;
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

export function receivedCanvasPath(id: string) {
  if (!shareId.safeParse(id).success) throw new ServerError("invalid");
  return receivedPath + "/" + segment(id);
}

export function openReceivedCanvas(client: ServerClient, id: string, signal: AbortSignal) {
  return client.send(
    "GET",
    receivedCanvasPath(id),
    (body) => {
      const value = parse(opened, body);
      return value?.shareId === id ? value : null;
    },
    undefined,
    { signal },
  );
}
