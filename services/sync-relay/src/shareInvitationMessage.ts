import {
  button,
  code as codeBox,
  emailHtml,
  gap,
  heading,
  item,
  linkFallback,
  literal,
  mailto,
  note,
  paragraphBreak,
  rule,
  sender,
  steps,
  strong,
  subheading,
  webUrl,
} from "@dohc/workspace-auth/email";
import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT } from "@dohc/security-contract/share-discussion";
import { canvasInvitationPageUrl } from "@dohc/workspace-contracts/deep-links";
import { canonicalRelayUrl } from "@dohc/workspace-contracts/relay-values";

const NAME_MAX_CHARS = 120;
const ADDRESS_MAX_CHARS = 320;
const SHARE_CODE_ID_MAX_CHARS = 128;

const ROLES = new Map([
  ["view", { sentence: "You can view it.", label: "Can view" }],
  ["comment", { sentence: "You can comment on it.", label: "Can comment" }],
  ["edit", { sentence: "You can edit it.", label: "Can edit" }],
]);

function oneLine(value: string, maxChars: number): string {
  return Array.from(
    value
      .replace(/(?![\s\u200c\u200d])[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, maxChars)
    .join("")
    .trim();
}

export function shareCodeForRelay(
  shareId: string,
  relayPublicOrigin: string | undefined,
): string | null {
  const relayUrl = relayPublicOrigin === undefined ? null : canonicalRelayUrl(relayPublicOrigin);
  if (
    relayUrl === null ||
    relayUrl !== new URL(relayUrl).origin ||
    shareId.length > SHARE_CODE_ID_MAX_CHARS ||
    !/^[a-z0-9][a-z0-9-]*$/u.test(shareId)
  )
    return null;
  return `dohc-share:${shareId}:${relayUrl}`;
}

/**
 * The page that opens a shared canvas in dohc. dohc signs in to the page's own
 * server, so there is none when the browser and the relay use different ones.
 */
export function canvasInvitationUrlFor(
  shareId: string,
  origins: { relay: string | undefined; browser: string | undefined },
): string | null {
  const relayUrl = origins.relay === undefined ? null : canonicalRelayUrl(origins.relay);
  return relayUrl === null ||
    origins.browser === undefined ||
    relayUrl !== canonicalRelayUrl(origins.browser)
    ? null
    : canvasInvitationPageUrl({ shareId, serverUrl: relayUrl });
}

// A name shown as the sender must not pass for an address or a website. When
// it could, the email names the inviter by address only.
export function inviterDisplayName(name: string | null): string | null {
  const shown = oneLine(name ?? "", SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT);
  return shown && !/[@<>]|:\/\/|[\p{L}\p{N}-][.\u3002\uff0e\uff61]\p{L}{2,}/u.test(shown)
    ? shown
    : null;
}

export function shareInvitationMessage(input: {
  workspace?: boolean;
  recipientEmail: string;
  inviterEmail: string;
  inviterName: string | null;
  subjectName: string | null;
  access: string;
  browserInvitationUrl: string | null;
  shareCode: string | null;
  /** A canvas opens in the dohc app; its browser link, second, opens its files only. */
  canvas?: boolean;
  /** The page that opens the canvas. It is then the email's one button. */
  canvasInvitationUrl?: string | null;
}): EmailMessage {
  const recipient = input.recipientEmail;
  const inviterEmail = oneLine(input.inviterEmail, ADDRESS_MAX_CHARS);
  const inviterName = inviterDisplayName(input.inviterName);
  const inviter = inviterName ?? inviterEmail;
  const inviterWithAddress = inviterName ? `${inviterName} (${inviterEmail})` : inviterEmail;
  const name = oneLine(input.subjectName ?? "", NAME_MAX_CHARS).replace(
    /["\u201c\u201d\u201e\u201f\u00ab\u00bb]/gu,
    "'",
  );
  const what = name ? `"${name}"` : input.workspace ? "a workspace" : "work";
  const invited = input.workspace ? `invited you to ${what}` : `shared ${what} with you`;
  const subject = `${inviter} ${invited}`;
  const role = ROLES.get(input.access);
  const canvasUrl = input.canvasInvitationUrl && webUrl(input.canvasInvitationUrl);
  const browserUrl = !canvasUrl && input.browserInvitationUrl && webUrl(input.browserInvitationUrl);
  const browserFirst = browserUrl && !input.canvas;
  const fallbackUrl = canvasUrl || browserUrl;
  const filesOnly = "This shows the canvas's files only, without its layout or Room.";
  const code = input.shareCode;

  const inApp = [
    browserFirst ? "Using the dohc app?" : "Open in the dohc app:",
    `Sign in with ${recipient}. Choose Sharing, then Shared with me.`,
    ...(code ? [`Or choose Open a share and paste this code:\n${code}`] : []),
  ].join(" ");
  const text = [
    `${inviterWithAddress} ${invited}.${role ? ` ${role.sentence}` : ""}`,
    ...(browserFirst
      ? [`Open in browser:\n${browserUrl}\nSign in or create an account with ${recipient}.`]
      : []),
    ...(canvasUrl
      ? [
          `Open canvas:\n${canvasUrl}\nSign in with ${recipient}.`,
          ...(code ? [`Share code, if the link does not open dohc:\n${code}`] : []),
        ]
      : [inApp]),
    ...(browserUrl && !browserFirst
      ? [
          `Or open its files in a browser:\n${browserUrl}\n${filesOnly} Sign in or create an account with ${recipient}.`,
        ]
      : []),
    `You got this because ${inviterWithAddress} invited ${recipient}. If you do not know them, ignore this email. Nothing happens if you do.`,
  ].join("\n\n");

  const browser = browserFirst
    ? [
        button(browserUrl, "Open in browser"),
        gap(12),
        note(
          [
            "Opens ",
            literal(new URL(browserUrl).host),
            ". Sign in or create an account with ",
            literal(recipient),
            ".",
          ],
          "below",
        ),
        rule(),
      ]
    : [];
  const filesInBrowser =
    browserUrl && !browserFirst
      ? [
          rule(),
          subheading("Or open its files in a browser"),
          note(
            [
              `${filesOnly} Opens `,
              literal(new URL(browserUrl).host),
              ". Sign in or create an account with ",
              literal(recipient),
              ".",
            ],
            "below",
          ),
          gap(12),
          button(browserUrl, "Open files in browser"),
        ]
      : [];
  const openCanvas = canvasUrl
    ? [
        button(canvasUrl, "Open canvas"),
        gap(12),
        note(["Sign in with ", literal(recipient), "."], "below"),
        ...(code
          ? [
              gap(16),
              note(["Share code, if the button does not open dohc: ", literal(code)], "below"),
            ]
          : []),
      ]
    : [
        ...browser,
        subheading(browserFirst ? "Using the dohc app?" : "Open in the dohc app"),
        steps([
          "Sign in with ",
          literal(recipient),
          ". Choose ",
          strong("Sharing"),
          ", then ",
          strong("Shared with me"),
          ".",
          ...(code ? [" Or choose ", strong("Open a share"), " and paste this code:"] : []),
        ]),
        ...(code ? [codeBox(code)] : []),
        ...filesInBrowser,
      ];
  const html = emailHtml({
    title: subject,
    preheader: [
      role?.sentence,
      browserFirst ? "Open it in your browser or the dohc app." : "Open it in the dohc app.",
    ]
      .filter(Boolean)
      .join(" "),
    card: [
      sender(inviterName, inviterEmail),
      heading(
        input.workspace
          ? "Invited you to a workspace"
          : canvasUrl
            ? "Shared a canvas with you"
            : "Shared work with you",
      ),
      item(name || (input.workspace ? "Workspace" : "Shared work"), role?.label ?? null),
      gap(24),
      ...openCanvas,
    ],
    footer: [
      "You got this because ",
      ...(inviterName ? [inviterName, " (", mailto(inviterEmail), ")"] : [mailto(inviterEmail)]),
      " invited ",
      literal(recipient),
      ". If you do not know them, ignore this email. Nothing happens if you do.",
      ...(fallbackUrl ? [paragraphBreak(), linkFallback(fallbackUrl)] : []),
    ],
  });

  return {
    to: recipient,
    subject,
    text: `${text}\n`,
    html,
    ...(inviterName ? { fromName: inviterName } : {}),
  };
}
