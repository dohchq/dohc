import { z } from "zod";

// The utility returns text only. In a sheet, the empty string is a blank cell
// and null marks a formula whose last result was never saved.
const block = z.union([
  z.object({ text: z.string(), heading: z.int().min(0).max(6) }),
  z.object({ rows: z.array(z.array(z.string())) }),
]);
const sheet = z.object({
  name: z.string().max(255),
  columns: z.int().min(0).max(256),
  rows: z.array(z.array(z.string().nullable()).max(256)).max(20000),
});
export const OfficePreview = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("slides"), slides: z.array(z.string()).min(1).max(4096) }),
  z.object({ kind: z.literal("word"), legacy: z.boolean(), blocks: z.array(block).max(10000) }),
  z.object({ kind: z.literal("excel"), sheets: z.array(sheet).min(1).max(128) }),
  z.object({ kind: z.literal("error"), message: z.string().max(300) }),
]);
export type OfficePreview = z.infer<typeof OfficePreview>;
export type WordBlock = z.infer<typeof block>;
export type Sheet = z.infer<typeof sheet>;
export const DocumentPreviewResult = z.union([
  OfficePreview,
  z.object({ kind: z.literal("pdf"), bytes: z.instanceof(Uint8Array) }),
  z.object({
    kind: z.literal("picture"),
    mediaType: z.string().startsWith("image/"),
    bytes: z.instanceof(Uint8Array),
  }),
  z.object({ kind: z.literal("cancelled") }),
]);
export type DocumentPreviewResult = z.infer<typeof DocumentPreviewResult>;
