import { createHash } from "node:crypto";
import { matchesIfNoneMatch } from "@dohc/service-http";

/** Serializes JSON with a strong SHA-256 ETag and returns 304 Not Modified on a weak-aware If-None-Match match. */
export function conditionalJsonResponse(
  request: Request,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const payload = JSON.stringify(body);
  const etag = `"${createHash("sha256").update(payload).digest("hex")}"`;
  const responseHeaders = { "cache-control": "private, no-cache", ...headers, etag };
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "application/json", ...responseHeaders },
  });
}
