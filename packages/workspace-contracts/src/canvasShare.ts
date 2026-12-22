import { z } from "zod";
import { IncomingWebhookSummary, MAX_INCOMING_WEBHOOKS_PER_WORKSPACE } from "./incomingWebhooks";

// Share a canvas with one person (ADR 0023). The caller names the canvas, the
// person and the lists. Main fills in the canvas folder, its Room, its title
// and each list's current rules, and the relay grants all of it in one step.
const Id = z.string().min(1).max(200);
export const ShareLevel = z.enum(["view", "comment", "edit"]);
export type ShareLevel = z.infer<typeof ShareLevel>;

export const ShareCanvasInput = z
  .object({
    canvas: z.string().trim().min(1).max(256),
    to: z
      .string()
      .trim()
      .max(320)
      .regex(/^[^\s@]+@[^\s@]+$/, "Give the person's email address."),
    level: ShareLevel.default("view"),
    // No operationIds: the list comes with its read operations.
    lists: z
      .array(
        z.object({ datasetId: Id, operationIds: z.array(Id).min(1).max(128).optional() }).strict(),
      )
      .max(64)
      .optional(),
    // Document Collections, each by its folder. Their records come at the share's level.
    collections: z.array(z.string().min(1).max(1024)).max(64).optional(),
  })
  .strict();
export type ShareCanvasInput = z.infer<typeof ShareCanvasInput>;

export const ShareCanvasResult = z
  .object({
    canvas: z.object({ folder: z.string().min(1).max(256), title: z.string().max(256) }).strict(),
    shareId: Id,
    grantId: Id,
    access: ShareLevel,
    // The invitation: it opens the canvas in dohc. Optional, so an app from
    // before it was returned still answers.
    shareCode: z.string().min(1).max(4096).optional(),
    // At edit only: a browser page with the canvas's files, without its layout or Room.
    browserInvitationUrl: z.string().url().optional(),
    // Whether the relay emailed the invitation. The share code works either way.
    invitationEmail: z.enum(["sent", "unavailable", "limit", "failed"]).optional(),
    invitationEmailLimit: z
      .object({
        limit: z.number().int().positive(),
        windowHours: z.number().int().positive(),
        sent: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    // The Document Collections that came along, and how many records the
    // server holds for each. Records added later are shared too.
    collections: z
      .array(z.object({ path: z.string(), records: z.number().int().nonnegative() }).strict())
      .max(64)
      .optional(),
    // The incoming webhooks this share pauses once they accept, because
    // incoming webhooks run only in private Collections, or that dohc couldn't
    // check the server's webhooks.
    // Bounded as the server's webhook listing is, so any real answer parses.
    pausedWebhooks: z
      .array(IncomingWebhookSummary.pick({ name: true, collectionPath: true }).strict())
      .max(MAX_INCOMING_WEBHOOKS_PER_WORKSPACE)
      .optional(),
    webhooksUnchecked: z.literal(true).optional(),
  })
  .strict();
export type ShareCanvasResult = z.infer<typeof ShareCanvasResult>;

export const ShareGrantInput = z.object({ shareId: Id, grantId: Id }).strict();
export type ShareGrantInput = z.infer<typeof ShareGrantInput>;
export const ShareLevelInput = ShareGrantInput.extend({ level: ShareLevel }).strict();
export type ShareLevelInput = z.infer<typeof ShareLevelInput>;

export const ShareGrantResult = z
  .object({ grantId: Id, access: ShareLevel, status: z.enum(["active", "revoked"]) })
  .strict();
export type ShareGrantResult = z.infer<typeof ShareGrantResult>;
