import { z } from "zod";

export const LAST_SEEN_FORMAT_VERSION = 1 as const;
export const LAST_SEEN_MAX_OBJECTS = 128;
export const LAST_SEEN_MAX_KEY_CHARS = 512;
export const LAST_SEEN_MAX_SERIALIZED_BYTES = 32 * 1024;
export const LAST_SEEN_MAX_BODY_BYTES = 64 * 1024;
export const LAST_SEEN_FUTURE_SKEW_MS = 60_000;
const LAST_SEEN_KEY_PREFIXES = ["file:", "app:", "collection:", "dataset:"] as const;

export interface WorkspaceLastSeenCursor {
  version: typeof LAST_SEEN_FORMAT_VERSION;
  workspaceSeenAtMs: number;
  objects: Record<string, number>;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const encoder = new TextEncoder();

const isValidLastSeenTimestamp = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function isValidLastSeenKey(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > LAST_SEEN_MAX_KEY_CHARS) return false;
  if (CONTROL_CHARS.test(v)) return false;
  return LAST_SEEN_KEY_PREFIXES.some((p) => v.startsWith(p) && v.length > p.length);
}

export const lastSeenFileKey = (path: string) => `file:${path}`;
export const lastSeenAppKey = (appRoot: string) => `app:${appRoot}`;
export const lastSeenCollectionKey = (folder: string) => `collection:${folder}`;
export const lastSeenDatasetKey = (datasetId: string) => `dataset:${datasetId}`;
export const serializedCursorBytes = (c: WorkspaceLastSeenCursor) =>
  encoder.encode(JSON.stringify(c)).byteLength;

const clampTs = (v: number, max?: number) => {
  const safe = Math.max(0, Math.trunc(v));
  return max === undefined ? safe : Math.min(safe, Math.max(0, Math.trunc(max)));
};

/**
 * Canonicalizes a cursor monotonically. Any entry evicted for count or byte bounds
 * raises `workspaceSeenAtMs` so `effectiveSeenAt(cursor, key)` never moves backwards.
 */
export function compactLastSeenCursor(
  workspaceSeenAtMs: number,
  entries: Iterable<readonly [string, number]>,
  maxAtMs?: number,
): WorkspaceLastSeenCursor {
  let floor = clampTs(workspaceSeenAtMs, maxAtMs);
  const byKey = new Map<string, number>();
  for (const [k, raw] of entries) {
    if (!isValidLastSeenKey(k) || !isValidLastSeenTimestamp(raw)) continue;
    const ts = clampTs(raw, maxAtMs);
    if (ts > (byKey.get(k) ?? -1)) byKey.set(k, ts);
  }
  const kept = [...byKey.entries()]
    .filter(([, ts]) => ts > floor)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const evictOldest = () => {
    const oldest = kept.shift();
    if (!oldest) return;
    floor = Math.max(floor, oldest[1]);
    while (kept.length > 0 && kept[0]![1] <= floor) kept.shift();
  };
  while (kept.length > LAST_SEEN_MAX_OBJECTS) evictOldest();
  const build = (): WorkspaceLastSeenCursor => {
    const objects: Record<string, number> = Object.create(null);
    for (const [k, ts] of [...kept].sort((a, b) => a[0].localeCompare(b[0]))) objects[k] = ts;
    return { version: LAST_SEEN_FORMAT_VERSION, workspaceSeenAtMs: floor, objects: { ...objects } };
  };
  let cursor = build();
  while (kept.length > 0 && serializedCursorBytes(cursor) > LAST_SEEN_MAX_SERIALIZED_BYTES) {
    evictOldest();
    cursor = build();
  }
  return cursor;
}

export const clampLastSeenCursor = (c: WorkspaceLastSeenCursor, maxAtMs: number) =>
  compactLastSeenCursor(c.workspaceSeenAtMs, Object.entries(c.objects), maxAtMs);

export function mergeLastSeenCursors(
  left: WorkspaceLastSeenCursor | null,
  right: WorkspaceLastSeenCursor | null,
  maxAtMs?: number,
): WorkspaceLastSeenCursor | null {
  if (!left && !right) return null;
  if (!left)
    return compactLastSeenCursor(right!.workspaceSeenAtMs, Object.entries(right!.objects), maxAtMs);
  if (!right)
    return compactLastSeenCursor(left.workspaceSeenAtMs, Object.entries(left.objects), maxAtMs);
  return compactLastSeenCursor(
    Math.max(left.workspaceSeenAtMs, right.workspaceSeenAtMs),
    [...Object.entries(left.objects), ...Object.entries(right.objects)],
    maxAtMs,
  );
}

export const effectiveSeenAt = (c: WorkspaceLastSeenCursor, key: string) =>
  Math.max(c.workspaceSeenAtMs, Object.hasOwn(c.objects, key) ? c.objects[key]! : 0);

export const markWorkspaceSeen = (
  c: WorkspaceLastSeenCursor | null,
  atMs: number,
  maxAtMs?: number,
) =>
  compactLastSeenCursor(
    Math.max(c?.workspaceSeenAtMs ?? 0, clampTs(atMs, maxAtMs)),
    c ? Object.entries(c.objects) : [],
    maxAtMs,
  );

export const markObjectSeen = (
  c: WorkspaceLastSeenCursor | null,
  key: string,
  atMs: number,
  maxAtMs?: number,
) =>
  compactLastSeenCursor(
    c?.workspaceSeenAtMs ?? 0,
    [
      ...(c ? Object.entries(c.objects) : []),
      ...(isValidLastSeenKey(key) ? [[key, clampTs(atMs, maxAtMs)] as const] : []),
    ],
    maxAtMs,
  );

export function cursorsEqual(
  left: WorkspaceLastSeenCursor | null,
  right: WorkspaceLastSeenCursor | null,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.workspaceSeenAtMs !== right.workspaceSeenAtMs) return false;
  const lk = Object.keys(left.objects);
  if (lk.length !== Object.keys(right.objects).length) return false;
  return lk.every((k) => Object.hasOwn(right.objects, k) && left.objects[k] === right.objects[k]);
}

export function parseWorkspaceLastSeenCursor(
  raw: unknown,
): { ok: true; cursor: WorkspaceLastSeenCursor } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "last-seen cursor must be an object" };
  }
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k !== "version" && k !== "workspaceSeenAtMs" && k !== "objects") {
      return { ok: false, reason: `last-seen cursor has unexpected field "${k}"` };
    }
  }
  if (rec.version !== LAST_SEEN_FORMAT_VERSION) {
    return { ok: false, reason: `last-seen cursor version must be ${LAST_SEEN_FORMAT_VERSION}` };
  }
  if (!isValidLastSeenTimestamp(rec.workspaceSeenAtMs)) {
    return { ok: false, reason: "workspaceSeenAtMs must be a safe non-negative integer" };
  }
  if (!rec.objects || typeof rec.objects !== "object" || Array.isArray(rec.objects)) {
    return { ok: false, reason: "objects must be a map of object keys to timestamps" };
  }
  const entries = Object.entries(rec.objects as Record<string, unknown>);
  if (entries.length > LAST_SEEN_MAX_OBJECTS) {
    return {
      ok: false,
      reason: `last-seen cursor exceeds the ${LAST_SEEN_MAX_OBJECTS} object limit (${entries.length} objects)`,
    };
  }
  const validated: [string, number][] = [];
  for (const [k, v] of entries) {
    if (k.length > LAST_SEEN_MAX_KEY_CHARS) {
      return {
        ok: false,
        reason: `last-seen object key exceeds the ${LAST_SEEN_MAX_KEY_CHARS} character limit (${k.length} characters)`,
      };
    }
    if (!isValidLastSeenKey(k)) {
      return {
        ok: false,
        reason: "last-seen object key has an invalid prefix or control characters",
      };
    }
    if (!isValidLastSeenTimestamp(v)) {
      return {
        ok: false,
        reason: `last-seen timestamp for "${k}" must be a safe non-negative integer`,
      };
    }
    validated.push([k, v]);
  }
  const candidate: WorkspaceLastSeenCursor = {
    version: LAST_SEEN_FORMAT_VERSION,
    workspaceSeenAtMs: rec.workspaceSeenAtMs,
    objects: Object.fromEntries(validated),
  };
  const bytes = serializedCursorBytes(candidate);
  if (bytes > LAST_SEEN_MAX_SERIALIZED_BYTES) {
    return {
      ok: false,
      reason: `last-seen cursor exceeds the ${LAST_SEEN_MAX_SERIALIZED_BYTES} byte limit (${bytes} bytes)`,
    };
  }
  return { ok: true, cursor: compactLastSeenCursor(rec.workspaceSeenAtMs, validated) };
}

export const LastSeenObjectKeySchema = z
  .string()
  .min(1)
  .max(LAST_SEEN_MAX_KEY_CHARS)
  .refine(isValidLastSeenKey, "Invalid last-seen object key.");

export const WorkspaceLastSeenCursorSchema = z
  .object({
    version: z.literal(LAST_SEEN_FORMAT_VERSION),
    workspaceSeenAtMs: z.number().int().nonnegative().safe(),
    objects: z
      .record(LastSeenObjectKeySchema, z.number().int().nonnegative().safe())
      .refine(
        (o) => Object.keys(o).length <= LAST_SEEN_MAX_OBJECTS,
        `At most ${LAST_SEEN_MAX_OBJECTS} per-object last-seen entries are allowed.`,
      ),
  })
  .strict()
  .refine(
    (c) => serializedCursorBytes(c) <= LAST_SEEN_MAX_SERIALIZED_BYTES,
    `Last-seen cursor exceeds ${LAST_SEEN_MAX_SERIALIZED_BYTES} bytes.`,
  );
