import { z } from "zod";

// What the answers an app got say about changes made outside it. The record holds hashes and
// revision numbers only, never an operation's input or answer.

/**
 * One read an app made, as main reported it. Files have no revision, so an answer from them has a
 * token for what it read, and `at`, which orders the moments main read them.
 */
export type AppRead = {
  // The Collection it read, by its own id.
  dataset: string;
  read: string;
  answer: string;
} & ({ revision: number } | { token: string; at: number });

const Collection = z.object({
  // The answer last shown for each read, least recently used first: read, answer, revision.
  reads: z.array(z.tuple([z.string(), z.string(), z.number()])),
  // This widget's own writes that an outside change, or an unconfirmed write, still comes before.
  own: z.array(z.number()),
  // The lowest revision a dropped read was last answered at, and the newest one a shown mark covered.
  low: z.number().optional(),
  covered: z.number().optional(),
  // The newest outside change a mark is still due for.
  due: z.number().optional(),
  // The newest token, when it was read, and its number. Each change of token gets the next number.
  token: z.object({ value: z.string(), at: z.number(), number: z.number() }).optional(),
});
type Collection = z.infer<typeof Collection>;
export const AppReads = z.record(z.string(), Collection);
export type AppReads = z.infer<typeof AppReads>;

/** Reads kept for one widget, over all its Collections. */
export const MAX_READS = 512;
const MAX_OWN = 64;

const collection = (reads: AppReads, dataset: string): Collection =>
  (reads[dataset] ??= { reads: [], own: [] });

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

/** Takes an answer an app got, and says whether a mark is due for a change made outside this widget. */
export function answered(reads: AppReads, read: AppRead, limit = MAX_READS): boolean {
  const kept = collection(reads, read.dataset);
  let revision: number;
  if ("token" in read) {
    const { token: value, at } = read;
    const newest = kept.token;
    if (!newest || (value !== newest.value && at > newest.at))
      kept.token = { value, at, number: (newest?.number ?? 0) + 1 };
    // A late answer from before the newest token counts as the one before it.
    revision = kept.token!.number - (value === kept.token!.value ? 0 : 1);
  } else revision = past(kept.own, read.revision);
  const at = kept.reads.findIndex(([name]) => name === read.read);
  const last = at === -1 ? undefined : kept.reads.splice(at, 1)[0]!;
  // An answer from before the one shown is not news, and later ones are not compared with it.
  if (last && revision < last[2]) {
    kept.reads.push(last);
    return false;
  }
  // The same revision with another answer changed with time alone.
  const from =
    last?.[2] ?? (kept.low === undefined ? revision : Math.max(kept.low, kept.covered ?? -1));
  const due = from < revision && last?.[1] !== read.answer;
  kept.reads.push([read.read, read.answer, revision]);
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
