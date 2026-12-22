import { z } from "zod";
import { Layout } from "./canvas";
import { WorkReference } from "./links";

// What a signed-in browser reads to show a canvas: the home's canvases, one
// layout, and where each of its widgets opens.

/** Counts every layout file in the home, deleted canvases included. */
export const MAX_BROWSER_CANVASES = 2000;
/** Every layout file in the home together. Naming its canvases reads them all. */
export const MAX_BROWSER_LAYOUT_BYTES = 8 * 1024 * 1024;
/** The widgets one canvas can open in a browser. A widget past this answers `unavailable`. */
export const MAX_BROWSER_CANVAS_WIDGETS = 512;

const text = z.string().min(1).max(1024);
const sha256 = z.string().regex(/^[a-f\d]{64}$/);
const seq = z.int().nonnegative();

export const BrowserCanvasDestination = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("file"),
    path: text,
    objectId: text,
    blobSha256: sha256,
    contentKind: z.enum(["text", "binary"]),
  }),
  z.strictObject({
    kind: z.literal("collection"),
    datasetId: text,
    tableId: text,
    name: z.string().max(1024),
  }),
  z.strictObject({ kind: z.literal("documentCollection"), path: text }),
  z.strictObject({
    kind: z.literal("app"),
    name: text,
    /** Where this browser can open it, or null when only the dohc app can. */
    url: z
      .string()
      .regex(/^\/s\/apps\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64}$/)
      .nullable(),
  }),
  // Deliberately without a reason: hidden, moved and missing work answer alike.
  z.strictObject({ kind: z.literal("unavailable") }),
]);
export type BrowserCanvasDestination = z.infer<typeof BrowserCanvasDestination>;

const summary = { id: z.uuid(), title: Layout.shape.title };
export const BrowserCanvasSummary = z.discriminatedUnion("status", [
  z.strictObject({ ...summary, status: z.literal("ready") }),
  z.strictObject({ id: summary.id, status: z.literal("unreadable") }),
]);
export type BrowserCanvasSummary = z.infer<typeof BrowserCanvasSummary>;

export const BrowserCanvases = z.strictObject({
  ok: z.literal(true),
  /** The account this answers, which may not be the one a page opened with. */
  userId: text,
  workspaceId: text,
  /** Taken with the layout. Following the log from here misses no later change. */
  cursor: seq,
  epochLogFloor: seq,
  canvases: z.array(BrowserCanvasSummary).max(MAX_BROWSER_CANVASES),
  canvas: z
    .strictObject({
      layout: Layout,
      objectId: text,
      revision: sha256,
      hasDrawing: z.boolean(),
      /** Null when the Room can't be read here. */
      room: z.strictObject({ channelWireId: text }).nullable(),
      references: z.record(WorkReference, BrowserCanvasDestination),
    })
    .nullable(),
});
export type BrowserCanvases = z.infer<typeof BrowserCanvases>;
