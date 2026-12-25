import { z } from "zod";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { textHash } from "../textHash";
import { past, RESTORED, REVISION } from "./appReads";

// What a list widget last showed: a hash per record and per view, never a value. Records are compared
// whatever the sort, filter or layout, so a change that lands together with one of those still counts.
export const ListReads = z.object({
  // Record, hash and the revision it was read at, least recently read first.
  rows: z.array(z.tuple([z.string(), z.string(), REVISION])).max(1_000),
  // View, hash of what surrounds its records, those records with their hashes, and the revision. A
  // view has its own, so one that comes back is compared even when `rows` has let its records go.
  views: z
    .array(z.tuple([z.string(), z.string(), z.array(z.tuple([z.string(), z.string()])), REVISION]))
    .max(100),
  // This widget's own writes: their revisions, the version each left its record at, and the rules
  // it approved.
  own: z.array(REVISION).max(1_000),
  mine: z.array(z.tuple([z.string(), REVISION])).max(1_000),
  rules: z.array(z.string()).max(1_000),
});
export type ListReads = z.infer<typeof ListReads>;
export const noReads = (): ListReads => ({ rows: [], views: [], own: [], mine: [], rules: [] });

const MAX_ROWS = 512;
const MAX_VIEWS = 16;
const MAX_OWN = 64;
// Versions start at 1.
const DELETED = 0;

/**
 * Without `input`, only the records count, not which there are. `look`: the search, page, month and
 * so on that the widget shows as a whole, where this is what it shows.
 */
export type ListAsk = { operationId: string; input?: AppBackendJson; look?: string };
/** `asked`: when it was asked for. */
export type ListAnswer = {
  result: AppBackendJson;
  revision: number;
  asked?: number | undefined;
};
/** What one write of this widget's left behind. `rules`: it approved these. */
export type ListWrite = {
  result?: AppBackendJson;
  revision: number;
  rules?: string;
  replayed?: boolean;
};

const hash = (value: unknown) => textHash(JSON.stringify(value) ?? "").toString(36);
const record = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** This widget made these writes. Everything kept from just before them moves up past them. */
export function listWrote(list: ListReads, writes: readonly ListWrite[]): void {
  const own = [...new Set([...list.own, ...writes.map(({ revision }) => revision)])];
  for (const row of list.rows) row[2] = past(own, row[2]);
  for (const view of list.views) view[3] = past(own, view[3]);
  list.own = own.slice(-MAX_OWN);
  const mine = new Map(list.mine);
  for (const { result, rules } of writes) {
    if (rules) list.rules = [...list.rules, rules].slice(-MAX_OWN);
    const receipt = record(result);
    if (receipt?.id === undefined || typeof receipt.version !== "number") continue;
    const id = hash(receipt.id);
    mine.delete(id);
    mine.set(id, receipt.deleted === true ? DELETED : receipt.version);
  }
  list.mine = [...mine].slice(-MAX_OWN);
}

/**
 * This Collection was restored to an earlier revision. Its revisions and versions are used again, so
 * whatever differs now is news. Call it as that is known, before a write of this widget that is still
 * out has ended.
 */
export function listRestored(list: ListReads): void {
  for (const row of list.rows) row[2] = RESTORED;
  for (const view of list.views) view[3] = RESTORED;
  list.own = [];
  list.mine = [];
}

/** The newest revision kept. */
export const listTop = (list: ListReads) =>
  Math.max(-1, ...list.rows.map((row) => row[2]), ...list.views.map((view) => view[3]));

/**
 * Takes an answer this widget now shows, and says whether something else changed it since. `back`:
 * the Collection was restored to an earlier revision since the answer before it. `changed` hears after
 * which revision each part that differs was last shown.
 */
export function listRead(
  list: ListReads,
  ask: ListAsk,
  { result, revision }: ListAnswer,
  back = false,
  changed?: (since: number) => void,
): boolean {
  // An answer from before that was still waiting may have been taken since.
  if (back && listTop(list) > past(list.own, revision)) listRestored(list);
  const { rows: all, nextCursor, ...rest } = record(result) ?? { rest: result };
  const mine = new Map(list.mine);
  const known = new Map(list.rows.map((row) => [row[0], row]));
  const keyOf = (id: string, gone = false) => hash([ask.operationId, id, gone]);
  const ids = new Map<string, string>();
  // Records here that this widget made, or left as they are.
  const left = new Set<string>();
  // Records this widget already showed as they are here, in another view.
  const met = new Set<string>();
  let due = false;
  const differs = (since: number) => {
    due = true;
    changed?.(since);
  };
  // A change of this widget's own, or of time alone, leaves nothing else between the two.
  const news = (since: number) => past(list.own, since) < revision;
  // Nothing else changed since this widget showed that the record is gone from a view.
  const toldGone = (id: string) => {
    const gone = known.get(keyOf(id, true));
    return !!gone && !news(gone[2]);
  };
  for (const value of Array.isArray(all) ? all : []) {
    const row = record(value);
    if (!row) continue;
    const id = hash(row.id);
    const now = hash(row);
    ids.set(id, now);
    if (mine.has(id) && mine.get(id) === row.version) left.add(id);
    // Each operation gives its own fields.
    const key = keyOf(id);
    const last = known.get(key);
    // An answer from before the one shown is not news.
    if (last && revision < last[2]) continue;
    // One that left another view with this very change has been marked for it.
    if (last?.[1] === now || toldGone(id)) met.add(id);
    else if (last && news(last[2]) && !left.has(id)) differs(last[2]);
    known.delete(key);
    known.set(key, [key, now, revision]);
  }
  const keep = () => void (list.rows = [...known.values()].slice(-MAX_ROWS));
  keep();

  if (ask.input === undefined) return due;
  const view = hash([ask.operationId, ask.input]);
  const around = hash([rest, nextCursor !== undefined && nextCursor !== null]);
  const at = list.views.findIndex(([name]) => name === view);
  const last = list.views[at];
  if (last && revision < last[3]) return due;
  if (last) {
    list.views.splice(at, 1);
    const shown = new Map(last[2]);
    const came = [...ids].some(
      ([id, now]) => shown.get(id) !== now && !left.has(id) && !met.has(id),
    );
    const gone = [...shown.keys()].filter((id) => !ids.has(id) && mine.get(id) !== DELETED);
    // Or since it showed the record as it is now.
    const told = (id: string) => {
      const row = known.get(keyOf(id));
      return toldGone(id) || (!!row && !news(row[2]));
    };
    if ((came || gone.some((id) => !told(id)) || last[1] !== around) && news(last[3]))
      differs(last[3]);
    for (const id of gone) {
      const key = keyOf(id, true);
      known.delete(key);
      known.set(key, [key, "", revision]);
    }
    keep();
  }
  list.views = [
    ...list.views,
    [view, around, [...ids], revision] as ListReads["views"][number],
  ].slice(-MAX_VIEWS);
  return due;
}
