import { z } from "zod";

// What the answers an app got say about changes made outside it. The record holds hashes and
// revision numbers only, never an operation's input or answer.

/** A revision, version or sequence number kept here. A damaged one drops the record. */
export const REVISION = z.number().int().min(-1);
/** Before every revision, for what was kept of a Collection that then went back to an earlier one. */
export const RESTORED = -1;

/**
 * One read an app made, as main reported it. Files have no revision, so an answer from them has a
 * token for what it read, and `at`, which orders the moments main read them.
 */
export type AppRead = {
  // The Collection it read, by its own id.
  dataset: string;
  read: string;
  // The same read with each time in it given from now, for an app that asks about now or today.
  like?: string | undefined;
  answer: string;
  // Its Collection was restored to an earlier revision since the last answer.
  back?: boolean | undefined;
} & (
  | { revision: number }
  // `from`: the token before it, when this app itself made all that is new since.
  | { token: string; from?: string | undefined; at: number }
);

const Collection = z.object({
  // The answer last shown for each read, least recently used first: read, answer, revision.
  reads: z.array(z.tuple([z.string(), z.string(), REVISION])).max(1_000),
  // This widget's own writes that an outside change, or an unconfirmed write, still comes before.
  own: z.array(REVISION).max(1_000),
  // The lowest revision a dropped read was last answered at, and the newest one a shown mark covered.
  low: REVISION.optional(),
  covered: REVISION.optional(),
  // The newest outside change a mark is still due for.
  due: REVISION.optional(),
  // The newest token, when it was read, and its number. Each change of token gets the next number.
  token: z.object({ value: z.string(), at: z.number(), number: REVISION }).optional(),
});
type Collection = z.infer<typeof Collection>;
export const AppReads = z.record(z.string(), Collection);
export type AppReads = z.infer<typeof AppReads>;

/** Reads kept for one widget, over all its Collections. */
export const MAX_READS = 512;
const MAX_OWN = 64;

// A received app's Collection goes by the app's own name for it, or by none, which only the one
// Collection of an app can. From then on every name is that one.
function collection(reads: AppReads, dataset: string): Collection {
  if (reads[""]) return reads[""];
  const named = dataset === "" ? Object.keys(reads).at(-1) : undefined;
  if (named !== undefined) {
    reads[dataset] = reads[named]!;
    delete reads[named];
  }
  return (reads[dataset] ??= { reads: [], own: [] });
}

/** Its Collection was restored to an earlier revision, so whatever differs now is news. */
function wentBack(kept: Collection): void {
  for (const each of kept.reads) each[2] = RESTORED;
  if (kept.low !== undefined) kept.low = RESTORED;
  if (kept.due !== undefined) kept.due = RESTORED;
  delete kept.covered;
  kept.own = [];
}

/** Moves `revision` up through the writes this widget made right after it. */
export function past(own: readonly number[], revision: number): number {
  let at = revision;
  while (own.includes(at + 1)) at += 1;
  return at;
}

/** This widget wrote `revision`. Everything kept from just before it moves up, so it never looks new. */
export function ownWrite(reads: AppReads, dataset: string, revision: number): void {
  const kept = collection(reads, dataset);
  if (kept.own.includes(revision)) return;
  kept.own = [...kept.own, revision].slice(-MAX_OWN);
  for (const read of kept.reads) read[2] = past(kept.own, read[2]);
  if (kept.low !== undefined) kept.low = past(kept.own, kept.low);
  if (kept.covered !== undefined) kept.covered = past(kept.own, kept.covered);
}

/**
 * This Collection was restored to an earlier revision. Call it as that is known, before a write of this
 * widget that is still out has ended.
 */
export const restored = (reads: AppReads, dataset: string) => wentBack(collection(reads, dataset));

/** The newest revision kept for each Collection. */
export const tops = (reads: AppReads) =>
  new Map(
    Object.entries(reads).map(([dataset, kept]) => [
      dataset,
      Math.max(kept.low ?? 0, ...kept.reads.map((each) => each[2])),
    ]),
  );

/**
 * Whether two names can be of one read. After its hash a name says what each time in it is, with a
 * question mark for one that is both now and the start of a day.
 */
function same(one: string, other: string): boolean {
  if (one === other) return true;
  if (!one.includes("?") && !other.includes("?")) return false;
  const [first, second] = [one.split(" "), other.split(" ")];
  const fits = (time: string, each: string) =>
    time === each ||
    (time.endsWith("?") && (each === "now" || each.endsWith("?") || each === time.slice(0, -1)));
  return (
    first.length === second.length &&
    first.every((time, at) => fits(time, second[at]!) || fits(second[at]!, time))
  );
}

/** Takes an answer an app got, and says whether a mark is due for a change made outside this widget. */
export function answered(reads: AppReads, read: AppRead, limit = MAX_READS): boolean {
  const kept = collection(reads, read.dataset);
  let revision: number;
  if ("token" in read) {
    const { token: value, at } = read;
    const newest = kept.token;
    if (newest && read.from === newest.value && at > newest.at)
      kept.token = { ...newest, value, at };
    else if (!newest || (value !== newest.value && at > newest.at))
      kept.token = { value, at, number: (newest?.number ?? 0) + 1 };
    else if (value === newest.value) newest.at = Math.max(newest.at, at);
    // A late answer from before the newest token counts as the one before it.
    revision = kept.token!.number - (value === kept.token!.value ? 0 : 1);
  } else {
    const { revision: now } = read;
    revision = past(kept.own, now);
    // An answer from before that was still waiting has been taken since.
    if (read.back && kept.reads.some((each) => each[2] > revision)) {
      wentBack(kept);
      revision = now;
    }
  }
  const asked = read.like ?? read.read;
  const found = kept.reads.filter(([name]) => name === read.read || same(name, asked));
  // Of two meanings of one time, the app goes by the one it was answered for last.
  const either = asked.includes("?");
  const last =
    (either ? undefined : found.find(([name]) => name === read.read)) ??
    (either ? undefined : found.find(([name]) => name === asked)) ??
    found.at(-1);
  const names = new Set([...(either ? found.map(([name]) => name) : []), asked, read.read]);
  // An answer from before the one shown is not news, and later ones are not compared with it.
  if (last && revision < last[2]) return false;
  kept.reads = kept.reads.filter(([name]) => !names.has(name));
  // The same revision with another answer changed with time alone.
  const from =
    last?.[2] ?? (kept.low === undefined ? revision : Math.max(kept.low, kept.covered ?? -1));
  const due = from < revision && last?.[1] !== read.answer;
  for (const name of names) kept.reads.push([name, read.answer, revision]);
  if (due) kept.due = Math.max(kept.due ?? -1, revision);
  drop(reads, limit);
  return due;
}

export const readsDue = (reads: AppReads) =>
  Object.values(reads).some(({ due }) => due !== undefined);

/** The mark for everything due here has been shown. */
export function readsShown(reads: AppReads): void {
  for (const kept of Object.values(reads)) {
    if (kept.due === undefined) continue;
    kept.covered = past(kept.own, Math.max(kept.covered ?? -1, kept.due));
    delete kept.due;
  }
}

/** Drops the oldest half, for reads whose names take too much room. False if there are none. */
export function dropHalf(reads: AppReads): boolean {
  const count = Object.values(reads).reduce((sum, kept) => sum + kept.reads.length, 0);
  drop(reads, Math.floor(count / 2));
  return count > 0;
}

function drop(reads: AppReads, limit: number): void {
  let count = 0;
  for (const { reads: all } of Object.values(reads)) count += all.length;
  for (; count > limit; count -= 1) {
    // The Collection with the most reads gives up its oldest, so a busy one can't push out a quiet one.
    const fullest = Object.values(reads).reduce((a, b) =>
      b.reads.length > a.reads.length ? b : a,
    );
    const [, , revision] = fullest.reads.shift()!;
    fullest.low = Math.min(fullest.low ?? revision, revision);
  }
}
