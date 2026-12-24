import { z } from "zod";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { textHash } from "../textHash";
import { past, REVISION } from "./appReads";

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

/** Without `input`, only the records count, not which there are. */
export type ListAsk = { operationId: string; input?: AppBackendJson };
export type ListAnswer = { result: AppBackendJson; revision: number };
/** What one write of this widget's left behind. `rules`: it approved these. */
export type ListWrite = { result?: AppBackendJson; revision: number; rules?: string };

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

/** Takes an answer this widget now shows, and says whether something else changed it since. */
export function listRead(list: ListReads, ask: ListAsk, { result, revision }: ListAnswer): boolean {
  const { rows: all, nextCursor, ...rest } = record(result) ?? { rest: result };
  const mine = new Map(list.mine);
  const known = new Map(list.rows.map((row) => [row[0], row]));
  const ids = new Map<string, string>();
  // Records here that this widget made, or left as they are.
  const left = new Set<string>();
  // Records this widget already showed as they are here, in another view.
  const met = new Set<string>();
  let due = false;
  // A change of this widget's own, or of time alone, leaves nothing else between the two.
  const news = (since: number) => past(list.own, since) < revision;
  for (const value of Array.isArray(all) ? all : []) {
    const row = record(value);
    if (!row) continue;
    const id = hash(row.id);
    const now = hash(row);
    ids.set(id, now);
    if (mine.has(id) && mine.get(id) === row.version) left.add(id);
    // Each operation gives its own fields.
    const key = hash([ask.operationId, row.id]);
    const last = known.get(key);
    // An answer from before the one shown is not news.
    if (last && revision < last[2]) continue;
    if (last?.[1] === now) met.add(id);
    if (last && last[1] !== now && news(last[2]) && !left.has(id)) due = true;
    known.delete(key);
    known.set(key, [key, now, revision]);
  }
  list.rows = [...known.values()].slice(-MAX_ROWS);

  if (ask.input === undefined) return due;
  const view = hash([ask.operationId, ask.input]);
  const around = hash([rest, nextCursor !== undefined && nextCursor !== null]);
  const at = list.views.findIndex(([name]) => name === view);
  const last = list.views[at];
  if (last && revision < last[3]) return due;
  if (last) {
    list.views.splice(at, 1);
    const shown = new Map(last[2]);
    const moved =
      [...ids].some(
        ([id, now]) => shown.get(id) !== now && !left.has(id) && !(shown.has(id) && met.has(id)),
      ) || [...shown.keys()].some((id) => !ids.has(id) && mine.get(id) !== DELETED);
    if ((moved || last[1] !== around) && news(last[3])) due = true;
  }
  list.views = [
    ...list.views,
    [view, around, [...ids], revision] as ListReads["views"][number],
  ].slice(-MAX_VIEWS);
  return due;
}
