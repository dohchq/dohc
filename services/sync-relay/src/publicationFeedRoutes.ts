import { createHash, timingSafeEqual } from "node:crypto";
import { guardRelayResponses } from "./relayResponseStanding";
import type { StorageContext } from "./storage/context";
import { readPublicationFeed, readPublicationFeedFile } from "./storage/publicationFeed";

export const PUBLICATION_FEED_KEY_HEADER = "x-dohc-publication-feed-key";
export const PUBLICATION_FEED_CHANGES = "/internal/app-publications/changes";
export const PUBLICATION_FEED_FILE = "/internal/app-publications/:publicationId/files/:sha256";
const FILE_PATH = /^\/internal\/app-publications\/([a-f0-9]{64})\/files\/([a-f0-9]{64})$/;
const MAX_LIMIT = 100;

/** The request log pattern of a feed path, so the log never holds a publication ID or file hash. */
export function publicationFeedPattern(pathname: string) {
  if (pathname === PUBLICATION_FEED_CHANGES) return PUBLICATION_FEED_CHANGES;
  return FILE_PATH.test(pathname) ? PUBLICATION_FEED_FILE : undefined;
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const NO_STORE = { "cache-control": "no-store" };
const notFound = () =>
  Response.json({ ok: false, error: "not found" }, { status: 404, headers: NO_STORE });

/**
 * What an operator's review service reads: public link apps as they are published, withdrawn, restored and taken
 * down, and the files each lists. A caller without the key gets the same 404 as an unknown route.
 */
export function createPublicationFeedRoutes(options: { storage: StorageContext; key: string }) {
  const expected = digest(options.key);
  return guardRelayResponses(options.storage, async (request) => {
    const presented = request.headers.get(PUBLICATION_FEED_KEY_HEADER);
    if (
      request.method !== "GET" ||
      presented === null ||
      !timingSafeEqual(digest(presented), expected)
    )
      return notFound();
    const url = new URL(request.url);
    const file = FILE_PATH.exec(url.pathname);
    if (file) {
      const bytes = readPublicationFeedFile(options.storage, file[1]!, file[2]!);
      if (!bytes) return notFound();
      return new Response(Buffer.from(bytes), {
        headers: { "content-type": "application/octet-stream", ...NO_STORE },
      });
    }
    if (url.pathname !== PUBLICATION_FEED_CHANGES) return notFound();
    const after = url.searchParams.get("after") ?? "0",
      limit = url.searchParams.get("limit") ?? "50";
    if (
      !/^\d{1,16}$/.test(after) ||
      !Number.isSafeInteger(Number(after)) ||
      !/^\d{1,3}$/.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > MAX_LIMIT
    )
      return Response.json(
        {
          ok: false,
          error: `Set after to a non-negative integer and limit to a whole number from 1 to ${MAX_LIMIT}.`,
        },
        { status: 400, headers: NO_STORE },
      );
    const page = readPublicationFeed(options.storage, Number(after), Number(limit));
    return Response.json({ ok: true, ...page }, { headers: NO_STORE });
  });
}
