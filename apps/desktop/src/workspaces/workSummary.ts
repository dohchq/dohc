import type { HistoryDayPage } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import {
  WORK_PAIRS,
  dayKey,
  pairBit,
  type WorkBy,
  type WorkPick,
  type WorkSummaryStore,
} from "./workSummaryStore";

/** A page counts when it grew by at least this much over the day. */
export const PAGE_GROWTH_BYTES = 280;
/** Arrivals a day can bring, besides one first. */
const DAY_ARRIVALS = 2;

/** The accounts this computer's person works as here, and whether an unattributed edit is theirs. */
export interface ThisPerson {
  ids: ReadonlySet<string>;
  unattributedCounts: boolean;
}
type MomentAuthors = NonNullable<HistoryDayPage["authors"]>[number];

/** The person, or their agent, when every author of a moment is one of them. Anyone else is null. */
export function workBy(authors: MomentAuthors, me: ThisPerson): WorkBy | null {
  const each = (authors ?? [{ kind: "unattributed" as const }]).map((author) => {
    if (!("kind" in author)) return null;
    switch (author.kind) {
      case "unattributed":
        return me.unattributedCounts ? "person" : null;
      case "human":
        return me.ids.has(author.humanId) ? "person" : null;
      case "named":
        return me.ids.has(author.userId) ? "person" : null;
      case "agent":
        return author.onBehalfOf !== undefined && me.ids.has(author.onBehalfOf) ? "agent" : null;
      case "public":
      case "link":
      case "automation":
        return null;
      default:
        return author satisfies never;
    }
  });
  const [by] = each;
  return by && each.every((value) => value === by) ? by : null;
}

const dayStart = (day: string, plus = 0) => {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date + plus).getTime();
};
export const nextDay = (day: string) => dayKey(dayStart(day, 1));

/** The day's pairs in order: one first besides at most two others. */
export function pickDay(present: ReadonlySet<string>, seenPairs: number): WorkPick[] {
  const found = WORK_PAIRS.filter(([kind, by]) => present.has(`${kind}/${by}`)).map(
    ([kind, by]) => ({ kind, by, first: (seenPairs & pairBit({ kind, by })) === 0 }),
  );
  const bonus = found.find((pick) => pick.first);
  const others = found.filter((pick) => pick !== bonus).slice(0, DAY_ARRIVALS);
  return found.filter((pick) => pick === bonus || others.includes(pick));
}

/** Counts each finished day since each switch's last, and stores what arrived. */
export async function finalizeWorkSummary(deps: {
  store: WorkSummaryStore;
  readDay(startMs: number, endMs: number): Promise<HistoryDayPage[]>;
  collectionFolders(): Promise<readonly string[]>;
  me: ThisPerson;
  now: number;
}): Promise<void> {
  const today = dayKey(deps.now);
  const pages = new Map<number, Promise<[path: string, by: WorkBy][]>>();
  let folders: Promise<readonly string[]> | undefined;
  const pagesOn = (start: number, end: number) => {
    if (start >= end) return [];
    const known = pages.get(start);
    if (known) return known;
    const read = (async () => {
      const outside = await (folders ??= deps.collectionFolders());
      const found: [string, WorkBy][] = [];
      // A day too large for one engine reply counts nothing, so it can't stall the days after it.
      const dayPages = await deps.readDay(start, end).catch((error: unknown) => {
        if (error instanceof EngineRequestError && error.message === "response-wire-limit-exceeded")
          return [];
        throw error;
      });
      for (const page of dayPages) {
        if (
          page.authors === null ||
          page.beforeByteLength === null ||
          page.afterByteLength === null ||
          page.afterByteLength - page.beforeByteLength < PAGE_GROWTH_BYTES ||
          outside.some((folder) => page.path.startsWith(`${folder}/`))
        )
          continue;
        const bys = new Set(page.authors.map((authors) => workBy(authors, deps.me)));
        const [by] = bys;
        if (bys.size === 1 && by) found.push([page.path, by]);
      }
      return found;
    })();
    pages.set(start, read);
    return read;
  };
  for (const root of deps.store.pending()) {
    for (let day = root.day; day < today; day = nextDay(day)) {
      const midnight = dayStart(day);
      // Work recorded in the same millisecond as consent could precede it.
      const start = Math.max(midnight, (root.enabledAt ?? -1) + 1);
      // An app's own pages are not work it can see.
      const present = new Set(
        (await pagesOn(start, dayStart(day, 1)))
          .filter(([path]) => !path.startsWith(`${root.appRoot}/`))
          .map(([, by]) => `page/${by}`),
      );
      for (const by of deps.store.marks(day, root.appRoot, start > midnight ? start : 0))
        present.add(`app/${by}`);
      const picks = pickDay(present, deps.store.seenPairs(root.appRoot));
      // The switch may have changed while History was read; then this root stops here.
      if (!deps.store.record(root, day, nextDay(day), picks)) break;
    }
  }
}
