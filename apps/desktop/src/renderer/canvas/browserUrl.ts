// What a canvas browser card saves as its start address. Matches BrowserCard in workspace-contracts.
export const BROWSER_URL_MAX = 2048;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Sign-in callbacks and capability links carry these. A saved start page syncs with the canvas.
const SENSITIVE_WORDS = new Set(
  "auth authkey authtoken apikey accesskey accesstoken clientsecret code credential credentials csrf idtoken jsessionid jwt key nonce passcode passwd password phpsessid pwd refreshtoken secret secretkey sessid session sessionid sid sig signature ticket token verifier xsrf".split(
    " ",
  ),
);
const isSensitiveParam = (name: string) => {
  const lower = name.toLowerCase();
  return (
    lower === "state" ||
    name
      .replace(/([a-z\d])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[^a-z\d]+/)
      .some((word) => SENSITIVE_WORDS.has(word))
  );
};
// http or https at a named host, with no saved name or password.
const web = (url: URL | null): url is URL =>
  !!url &&
  /^https?:$/.test(url.protocol) &&
  /[^.]/.test(url.hostname) &&
  !url.username &&
  !url.password;

export type BrowserUrlResult = { ok: true; url: string } | { ok: false; error: string };
const fail = (error: string): BrowserUrlResult => ({ ok: false, error });
const tooLong = (length: number) =>
  fail(`This address is ${length} characters. A canvas browser keeps up to ${BROWSER_URL_MAX}.`);

/**
 * A typed web address as one a canvas browser opens: http or https only, with no saved name or password. A bare
 * local address opens over http and any other bare host with a dot over https. Nothing typed becomes a web search.
 */
export function normalizeBrowserUrl(raw: string): BrowserUrlResult {
  const typed = raw.trim();
  if (!typed) return fail("Enter a web address.");
  if (typed.length > BROWSER_URL_MAX) return tooLong(typed.length);
  if (/[\p{Cc}\s]/u.test(typed)) return fail("Web addresses can’t contain spaces.");
  // A scheme, unless what follows the colon is a port, as in localhost:3000.
  const explicit = /^[a-z][a-z\d+.-]*:(?!\d)/i.test(typed);
  const host = typed.split(/[/?#]/, 1)[0]!.toLowerCase();
  const local = LOOPBACK.has(host.replace(/:\d+$/, ""));
  const url = URL.parse(explicit ? typed : (local ? "http://" : "https://") + typed);
  if (url && (url.username || url.password))
    return fail("Remove the name and password from this address.");
  if (!web(url)) return fail("Use an address that starts with http:// or https://.");
  if (!explicit && !local && !url.hostname.includes("."))
    return fail("Enter a full web address, such as example.com.");
  return url.href.length > BROWSER_URL_MAX ? tooLong(url.href.length) : { ok: true, url: url.href };
}

/** A page's title on one line, as a heading or a card's saved title. */
export const pageTitle = (title: string | undefined) =>
  (title ?? "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, 200)
    .trim();

/** A page's own title, or "" when Chromium made it from the address, which can carry sign-in tokens. */
export function safeBrowserTitle(raw: string | undefined, current: string): string {
  const title = pageTitle(raw);
  const url = URL.parse(current);
  const host = url?.host ?? "";
  // The query or fragment, which a title made from the address shows.
  const tails = [url?.search, url?.hash].map((tail) => tail?.slice(1) ?? "");
  const derived =
    title.toLowerCase() === "about:blank" ||
    /^[a-z][a-z\d+.-]*:\/\//i.test(title) ||
    (!!host && title.startsWith(host) && /^([/?#]|$)/.test(title.slice(host.length))) ||
    tails.some((tail) => tail.length > 3 && title.includes(tail.slice(0, 40)));
  return derived ? "" : title;
}

/** What someone selected on a page, quoted so it reads as the page's words rather than theirs. */
export function quoteExcerpt(text: string | undefined): string {
  const quote = (text ?? "").replace(/\r\n?/g, "\n").trim().slice(0, 8000);
  return quote && quote.replace(/^/gm, "> ");
}

/** The address to save as a start page, without its fragment or any sign-in or capability parameters. */
export function cleanStartPageUrl(raw: string): string | null {
  const url = /[\p{Cc}\s]/u.test(raw) ? null : URL.parse(raw);
  if (!web(url)) return null;
  // Kept parameters stay as written, so nothing else in the address is re-encoded.
  const kept = url.search
    .slice(1)
    .split("&")
    .filter((pair) => pair && !isSensitiveParam([...new URLSearchParams(pair).keys()][0] ?? ""));
  const clean = url.origin + url.pathname + (kept.length ? "?" + kept.join("&") : "");
  return clean.length <= BROWSER_URL_MAX ? clean : null;
}
