import {
  buildCanvasInvitationUrl,
  type CanvasInvitationLink,
} from "@dohc/workspace-contracts/deep-links";
import { workLinkServerOrigin } from "@dohc/workspace-contracts/work-links";
import { opaqueLinkRefusal } from "./linkRefusal";
import { SHARE_WEB_SECURITY_HEADERS } from "./securityHeaders";
import { DOHC_MARK, escapeAttribute, PAGE_CSP, PAGE_STYLE } from "./workLinkPage";

const DOWNLOAD_URL = "https://dohc.computer/#downloads";
const INVITATION_STYLE =
  "main{max-width:440px;margin:0 auto;gap:20px}h1{margin:0;font-size:22px;line-height:1.3;text-align:center}" +
  "p{margin:0}.lead{text-align:center}ol{margin:4px 0 0;padding-left:20px}section{width:100%}" +
  "main>a{background:var(--mark);border-color:var(--mark);color:var(--bg)}main>a:hover{background:var(--ink)}" +
  "li a{display:inline;min-height:0;padding:0;border:0;border-radius:2px;text-decoration:underline}";

/**
 * What `<origin>/s/canvas/<share ID>` shows: Open in dohc, and how to get dohc. It looks nothing
 * up, so opening it uses nothing up, and every share ID gets the same page. dohc names the canvas
 * and who shared it once the invited account signs in.
 */
export function serveCanvasInvitationPage(shareId: string, origin: string): Response {
  const serverUrl = workLinkServerOrigin(origin);
  if (serverUrl === null) return opaqueLinkRefusal();
  const link: CanvasInvitationLink = { shareId, serverUrl };
  const open = escapeAttribute(buildCanvasInvitationUrl(link));
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>Canvas invitation</title><style>${PAGE_STYLE}${INVITATION_STYLE}</style></head>` +
      `<body><main>${DOHC_MARK}<h1>You’ve been invited to a canvas</h1>` +
      `<p class="lead">dohc is where people and their agents work together. Your email says who invited you.</p>` +
      `<a href="${open}">Open in dohc</a>` +
      `<p class="lead">Sign in with the email address the invitation was sent to.</p>` +
      `<section><p><strong>Don’t have dohc yet?</strong> Open this page on a computer.</p><ol>` +
      `<li><a href="${DOWNLOAD_URL}">Download dohc</a>, then open it once.</li>` +
      `<li>Come back to this page and choose Open in dohc.</li></ol></section>` +
      `<section><p><strong>Nothing happened?</strong> Update dohc, or use the share code in your email.</p></section>` +
      `</main></body></html>`,
    {
      headers: {
        ...SHARE_WEB_SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PAGE_CSP,
      },
    },
  );
}
