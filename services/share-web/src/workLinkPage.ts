import { buildWorkLinkHandoffUrl } from "@dohc/workspace-contracts/deep-links";
import { workLinkPathReference, workLinkServerOrigin } from "@dohc/workspace-contracts/work-links";
import { opaqueLinkRefusal } from "./linkRefusal";
import { SHARE_WEB_SECURITY_HEADERS } from "./securityHeaders";

/** The launch page's paper and ink in both themes, with nothing fetched. */
export const PAGE_STYLE =
  ":root{color-scheme:light dark;--bg:#faf9f5;--ink:#1c1b18;--mark:#2d342e;--line:#d8d4c8}" +
  "@media (prefers-color-scheme:dark){:root{--bg:#131211;--ink:#f6f4ee;--mark:#e4e1d8;--line:#3a3833}}" +
  'body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,"Segoe UI",sans-serif}' +
  "main{box-sizing:border-box;display:flex;min-height:100vh;min-height:100dvh;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:24px 16px}" +
  "svg{color:var(--mark)}a{display:inline-flex;min-height:44px;align-items:center;padding:8px 16px;border:1px solid var(--line);border-radius:8px;color:var(--ink);font-weight:500;text-decoration:none}" +
  "a:hover{background:color-mix(in srgb,var(--ink) 6%,transparent)}a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}";
/** DohcMark from packages/brand/src/DohcLogo.tsx at 48px, inlined as apps/site's pages inline it. The sign-in pages size it with CSS. */
export const DOHC_MARK = `<svg width="48" height="52" viewBox="0 0 96 104" role="img" aria-label="dohc"><path d="M48 10C62.5 10 73 19.5 73 33C73 37.9 71.6 41.3 69.5 45Q68.8 46.3 70.1 47C80.1 52.3 86 61.6 86 73C86 88.6 74 99.5 57.5 99.5C46.4 99.5 37.7 95.6 26 87.4L16 80.4Q12.1 77.7 10.9 73.1C8 62.6 8.2 53.2 10.5 44C15.6 23.6 29.6 10 48 10Z" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="9"/><circle cx="38" cy="57.5" r="10" fill="currentColor"/></svg>`;
export const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * What `<origin>/l/<reference>` shows in a browser: the dohc mark and Open in dohc.
 * Every well-formed reference gets the same page, so it says nothing about what the link names
 * or whether it exists. Any other path under /l/ is not found.
 */
export function serveWorkLinkPage(request: Request, pathname: string, origin: string): Response {
  const reference = request.method === "GET" ? workLinkPathReference(pathname) : null;
  const server = workLinkServerOrigin(origin);
  if (reference === null || server === null) return opaqueLinkRefusal();
  const open = escapeAttribute(buildWorkLinkHandoffUrl({ server, reference }));
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>dohc</title><style>${PAGE_STYLE}</style></head>` +
      `<body><main>${DOHC_MARK}<a href="${open}">Open in dohc</a></main></body></html>`,
    {
      headers: {
        ...SHARE_WEB_SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PAGE_CSP,
      },
    },
  );
}
