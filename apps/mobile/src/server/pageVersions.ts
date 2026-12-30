import { each, isFields, okAnswer, segment, text } from "./api";
import type { ServerClient } from "./client";
import { asked } from "./readLane";

/** The most a server lists (`MAX_PAGE_VERSIONS` in sync-relay). */
export const PAGE_VERSIONS_LISTED = 200;
/** Versions saved this close together are one sitting, as in the desktop's History. */
const SITTING_GAP_MS = 5 * 60_000;

export interface PageVersion {
  /** The change that replaced this text or recorded it separately during sync. */
  readonly momentId: string;
  readonly savedAtMs: number;
}

export interface PageVersions {
  readonly scanLimited: boolean;
  /** The page's newest change when it was read. A restore is refused once there is a newer one. */
  readonly headMomentId: string;
  readonly versions: readonly PageVersion[];
}

type Unavailable = "not-found" | "restore-unavailable";
type PageAt = { readonly path: string; readonly objectId: string };

const version = (item: unknown): PageVersion | null =>
  isFields(item) &&
  text(item.momentId, 256) &&
  typeof item.savedAtMs === "number" &&
  Number.isFinite(item.savedAtMs)
    ? { momentId: item.momentId, savedAtMs: item.savedAtMs }
    : null;

/** The operation's result, or why the server has none. A reason this build doesn't know reads as unavailable. */
function resultOf<T>(body: unknown, read: (result: Record<string, unknown>) => T | null) {
  const result = okAnswer(body)?.result;
  if (!isFields(result)) return null;
  if (result.ok === true) return read(result);
  if (result.ok !== false || typeof result.refusal !== "string") return null;
  return result.refusal === "not-found" ? "not-found" : "restore-unavailable";
}

export const readPageVersions = (body: unknown): PageVersions | Unavailable | null =>
  resultOf(body, (result) => {
    const versions = each(result.versions, version);
    return versions && text(result.headMomentId, 256)
      ? { headMomentId: result.headMomentId, versions, scanLimited: result.scanLimited === true }
      : null;
  });

export const readVersionText = (
  body: unknown,
): { readonly markdown: string } | Unavailable | null =>
  resultOf(body, (result) => (typeof result.text === "string" ? { markdown: result.text } : null));

export const listPageVersions = (
  client: ServerClient,
  workspaceId: string,
  page: PageAt,
  signal: AbortSignal,
) =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/pageVersions`,
    readPageVersions,
    {
      path: page.path,
      objectId: page.objectId,
    },
    { signal, turn: asked() },
  );

export const fetchPageVersion = (
  client: ServerClient,
  workspaceId: string,
  page: PageAt,
  momentId: string,
  signal: AbortSignal,
) =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/readPageVersion`,
    readVersionText,
    {
      path: page.path,
      objectId: page.objectId,
      momentId,
    },
    { signal, turn: asked() },
  );

/** The versions, newest first, in groups saved within five minutes of the next on the same day. */
export function versionSittings(
  versions: readonly PageVersion[],
): readonly (readonly PageVersion[])[] {
  const sittings: PageVersion[][] = [];
  const day = (ms: number) => new Date(ms).toDateString();
  for (const one of versions) {
    const last = sittings.at(-1)?.at(-1);
    if (
      last &&
      Math.abs(last.savedAtMs - one.savedAtMs) <= SITTING_GAP_MS &&
      day(last.savedAtMs) === day(one.savedAtMs)
    )
      sittings.at(-1)!.push(one);
    else sittings.push([one]);
  }
  return sittings;
}
