// A browser says where a request came from in `Sec-Fetch-Site`. share-web has two rules for it.

/**
 * Admits anything a browser does not mark as sent by another site, a sibling host on the same site included. The
 * routes that use it check an exact Origin on every write and send no CORS headers, so a sibling host can neither
 * write through them nor read their answers.
 */
export function fromThisSite(request: Request): boolean {
  return request.headers.get("sec-fetch-site") !== "cross-site";
}

/**
 * Admits only this origin's own pages, or a client that sends no fetch metadata, such as an older browser. The link
 * exchange, the link viewer's writes and its app list use it, so a sibling host on the same site cannot reach them.
 */
export function fromThisOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}
