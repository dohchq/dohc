import { badRequest, relayError } from "./errors";
import { parseString } from "./requestInputs";
import { MAX_ORIGIN_ID_CHARS } from "./wireLimits";
import type { StoredAnyShareSelector } from "./shareFilter";
import type { createShareInvitationEmailer } from "./shareInvitationEmail";
import type { createShareSummaries } from "./shareSummaries";

// A share with one named person, whatever it shares: the recipient found from
// an email address, the share's rows, and the invitation that ends the reply.

type Lookup = ((value: string) => Promise<string | null> | string | null) | undefined;
export type NamedShare = {
  shareId: string;
  grantId: string;
  workspaceId: string;
  granterUserId: string;
  selector: StoredAnyShareSelector;
  subjectName: string | null;
  access: string;
  createdAtMs: number;
};
export type NamedInvitations = {
  namedBrowserInvitation: ReturnType<typeof createShareSummaries>["namedBrowserInvitation"];
  emailShareInvitation: ReturnType<typeof createShareInvitationEmailer>;
  /** A canvas share's own address, when this server has one. */
  canvasInvitation?: (shareId: string) => { canvasInvitationUrl?: string };
};

/** Reads `recipientUserId`, refusing a share with oneself. */
export function parseRecipientUserId(raw: unknown, granterUserId: string): string {
  const userId = parseString(raw, "recipientUserId", MAX_ORIGIN_ID_CHARS);
  if (userId === granterUserId) throw relayError("self_share");
  return userId;
}

/** Reads `recipientEmail` and finds its account, refusing a share with oneself. */
export async function resolveRecipientEmail(
  raw: unknown,
  granterUserId: string,
  lookups: { resolveUserIdByEmail: Lookup; lookupUserEmail: Lookup },
): Promise<{ email: string; resolved: string | null }> {
  const email = parseString(raw, "recipientEmail", 320);
  if (!lookups.resolveUserIdByEmail) {
    throw badRequest("recipient email lookup is not available on this relay");
  }
  const normalized = email.trim().toLowerCase();
  const granterEmail = await lookups.lookupUserEmail?.(granterUserId);
  if (granterEmail?.trim().toLowerCase() === normalized) throw relayError("self_share");
  const resolved = await lookups.resolveUserIdByEmail(email);
  if (resolved === granterUserId) throw relayError("self_share");
  return { email: normalized, resolved };
}

/** The share and its one grant: to an account when `recipientUserId` is set, else a pending invite to `email`. */
export function namedShareRows(
  { grantId, access, selector, subjectName, ...share }: NamedShare,
  recipientUserId: string | null,
  email: string | null,
) {
  return {
    share: { ...share, selectorJson: JSON.stringify(selector), labels: { subjectName } },
    grant: {
      grantId,
      shareId: share.shareId,
      principalKind: recipientUserId ? ("user" as const) : ("email" as const),
      principalUserId: recipientUserId,
      principalEmail: recipientUserId ? null : email,
      access,
      generation: 1,
      status: "active" as const,
      createdAtMs: share.createdAtMs,
      revokedAtMs: null,
      parentGrantId: null,
    },
  };
}

/** The end of the reply: the share's browser link, then the invitation email when `email` is set. */
export async function namedInvitationReply(
  invitations: NamedInvitations,
  share: NamedShare,
  email: string | null,
) {
  const browserInvitation: { browserInvitationUrl?: string } = invitations.namedBrowserInvitation(
    share.workspaceId,
    share.grantId,
    share.selector,
    share.access,
  );
  return {
    ...browserInvitation,
    ...invitations.canvasInvitation?.(share.shareId),
    generation: 1,
    createdAtMs: share.createdAtMs,
    ...(email === null
      ? {}
      : await invitations.emailShareInvitation({
          inviterUserId: share.granterUserId,
          recipientEmail: email,
          shareId: share.shareId,
          grantId: share.grantId,
          subjectName: share.subjectName,
          access: share.access,
          browserInvitationUrl: browserInvitation.browserInvitationUrl ?? null,
        })),
  };
}
