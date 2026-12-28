import { z } from "zod";
import { OPAQUE_ID } from "./fields";

// Set while the handoff is a canvas invitation rather than a share link.
const CanvasInvitationHandoff = z
  .object({
    serverUrl: z.string().min(1).max(2048),
    // The signed-in account it was looked up for.
    email: z.string().min(1).max(320).optional(),
  })
  .strict();

export const ShareHandoffStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("idle") }).strict(),
  z
    .object({
      status: z.literal("waiting-for-sign-in"),
      statusId: OPAQUE_ID,
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("waiting-for-acceptance"),
      statusId: OPAQUE_ID,
      email: z.string().min(1).max(320),
    })
    .strict(),
  z.object({ status: z.literal("redeeming"), statusId: OPAQUE_ID }).strict(),
  z
    .object({
      status: z.literal("failed-wrong-server"),
      statusId: OPAQUE_ID,
      linkRelayUrl: z.string().min(1).max(2048),
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
  z
    .object({
      status: z.enum(["failed-refused", "failed-busy", "failed-network"]),
      statusId: OPAQUE_ID,
    })
    .strict(),
  z
    .object({
      status: z.literal("done"),
      statusId: OPAQUE_ID,
      shareId: OPAQUE_ID,
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
]);
export type ShareHandoffStatus = z.infer<typeof ShareHandoffStatus>;

export const AcceptShareHandoffPayload = z.object({ statusId: OPAQUE_ID }).strict();

export const DismissShareHandoffPayload = z.object({ statusId: OPAQUE_ID }).strict();
