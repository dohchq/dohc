export { cleanStartPageUrl, normalizeBrowserUrl } from "@dohc/workspace-contracts/browser-url";
export { pageTitle, safeBrowserTitle } from "@dohc/workspace-contracts/canvas";

/** What someone selected on a page, quoted so it reads as the page's words rather than theirs. */
export function quoteExcerpt(text: string | undefined): string {
  const quote = (text ?? "").replace(/\r\n?/g, "\n").trim().slice(0, 8000);
  return quote && quote.replace(/^/gm, "> ");
}
