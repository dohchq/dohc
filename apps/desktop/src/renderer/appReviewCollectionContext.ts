const PUBLICATION_ID = /^[a-f0-9]{64}$/;

export const APP_LINK_SECRET = {
  what: "the app link",
  again: "Open Published apps to copy it again.",
} as const;

/** Appends a verified app publication query parameter to an authorized http(s) share link. */
export function appLinkUrl(
  shareUrl: string | null | undefined,
  publicationId: string,
): string | null {
  if (!shareUrl || !PUBLICATION_ID.test(publicationId)) return null;
  let url: URL;
  try {
    url = new URL(shareUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.searchParams.set("app", publicationId);
  return url.toString();
}
