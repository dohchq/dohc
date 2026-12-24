import { createHash, randomUUID } from "node:crypto";
import type { AppData } from "../ipc/bridgeContract";
import type { LocalAppLaunchBackend } from "./localAppLaunch";

// Tells an app's widget which reads the app made and which writes were its own, so the widget can
// show a change made elsewhere. Only hashes and revision numbers leave here, never an input or answer.

const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 16);

export const appFilesDigest = (files: readonly { path: string; sha256: string }[]) =>
  hash(files.map(({ path, sha256 }) => [path, sha256]).sort());

const DAY = 86_400_000;
const NOW = 60_000;
// Past this many such times in one read, the rest count as now, or every one of them as the day.
const MAX_BOTH = 4;
const ALL_DAYS = -1;
const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const utcMidnight = (at: number) => Math.floor(at / DAY) * DAY;

/**
 * A moment as its distance from now. The start or last second of a day is given in days, and this
 * moment, rounded to a minute or not, always the same way.
 */
function fromNow(at: number, now: number): string {
  for (const start of [midnight, utcMidnight]) {
    // A second later, so the end of a day is the start of the next.
    const day = start(at + 1_000);
    if (Math.abs(at - day) <= 1_000) return `day ${Math.round((day - start(now)) / DAY)}`;
  }
  return Math.abs(at - now) < NOW ? "now" : `minute ${Math.round((at - now) / NOW)}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * The input with each time in it given from now. `clock`: it holds this very moment. `both`: how many
 * of its times are this moment and the start of a day, as in the minute after midnight. Each bit of
 * `days` takes one of them for the day.
 */
function timeless(input: unknown, now: number, days = 0) {
  let clock = false;
  let both = 0;
  const take = (at: number) => {
    const given = fromNow(at, now);
    if (Math.abs(at - now) >= NOW) return given;
    clock = true;
    if (given === "now") return given;
    both += 1;
    return days & (1 << (both - 1)) ? given : "now";
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (DATE.test(value)) {
        const today = new Date(now);
        const from = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
        const day = (Date.parse(value) - from) / DAY;
        return Number.isNaN(day) ? value : `day ${day}`;
      }
      const at = MOMENT.test(value) ? Date.parse(value) : NaN;
      return Number.isNaN(at) ? value : take(at);
    }
    if (typeof value === "number") {
      // A number within a year of now, in milliseconds or seconds, reads as a time.
      for (const at of [value, value * 1_000]) if (Math.abs(at - now) < 366 * DAY) return take(at);
      return value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, walk(each)]));
    return value;
  };
  return { input: walk(input), clock, both };
}

/** What names a read. One that asks about this very moment is never asked the same way again. */
function named(operation: unknown, input: unknown, now = Date.now()) {
  const from = timeless(input, now);
  const read = hash([operation, input]);
  const like = hash([operation, from.input]);
  if (from.clock) {
    // Which of them the app means shows only in how it asked before.
    const all = 1 << Math.min(from.both, MAX_BOTH);
    const or = Array.from({ length: all - 1 }, (_, days) => days + 1);
    if (from.both > MAX_BOTH) or.push(ALL_DAYS);
    return {
      read: like,
      ...(or.length
        ? { or: or.map((days) => hash([operation, timeless(input, now, days).input])) }
        : {}),
    };
  }
  return like === read ? { read } : { read, like };
}

type Invoke = { operation?: unknown; input?: unknown; dataset?: unknown };

/** Call it as a read or write is asked for, and what it returns as it ends: whether none ended between. */
export function askOrder() {
  const came = new Map<string, number>();
  return (dataset: string) => {
    const before = came.get(dataset) ?? 0;
    return () => {
      const now = came.get(dataset) ?? 0;
      came.set(dataset, now + 1);
      return now === before;
    };
  };
}

/** The read an answer came from. Null for an answer with no revision to compare. */
export function readData(
  dataset: string,
  input: Invoke,
  answer: unknown,
  newest = false,
): AppData | null {
  const { result, revision } = (answer ?? {}) as { result?: unknown; revision?: unknown };
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) return null;
  return {
    kind: "read",
    dataset,
    ...named(input.operation, input.input),
    answer: hash(result),
    ...(newest ? { newest } : {}),
    revision,
  };
}

/** Runs a write, and says it is out until it ends, however it ends. */
export async function writeData<T>(
  onData: (data: AppData) => void,
  run: () => Promise<T>,
  saved: (answer: T) => { dataset: string; revision: unknown } | null,
): Promise<T> {
  const id = randomUUID();
  onData({ kind: "write", id });
  let own: ReturnType<typeof saved> = null;
  try {
    const answer = await run();
    own = saved(answer);
    return answer;
  } finally {
    onData({
      kind: "wrote",
      id,
      ...(own && typeof own.revision === "number" && Number.isSafeInteger(own.revision)
        ? { saved: { dataset: own.dataset, revision: own.revision } }
        : {}),
    });
  }
}

export type CollectionFile = { path: string; sha256: string; latestMomentId: string };

/** A backend's `request` for one opened app, which also reports the app's reads and writes. */
export function watchedRequest(
  backend: LocalAppLaunchBackend,
  onData: (data: AppData) => void,
): LocalAppLaunchBackend["request"] {
  const { operation, collectionFiles } = backend;
  // The records this app made here, by path, with the write that made each. `listed` once a listing had it.
  const made = new Map<string, { momentId: string; listed: boolean }>();
  const creating = new Set<Promise<unknown>>();
  // One look at the files at a time. Lists that end meanwhile share the next, which starts after them.
  let looking: Promise<unknown> = Promise.resolve();
  let next: Promise<readonly CollectionFile[]> | null = null;
  // Lists are compared in turn, each with the one before it.
  let turn: Promise<unknown> = Promise.resolve();
  const look = (publicationId: string, authorityRevision: number) =>
    (next ??= looking.then(() => {
      next = null;
      const files = collectionFiles!(publicationId, authorityRevision, undefined);
      looking = files.catch(() => {});
      return files;
    }));
  const asking = askOrder();
  // What the files held at the last list, and when that was.
  let held: { token: string; rest: string } | undefined;
  let lastAt = 0;
  /** Whether a list asked for again after `files` were read differs only by what this app made since. */
  const onlyMade = (answer: unknown, again: unknown, files: readonly CollectionFile[]) => {
    const pathsOf = (page: unknown) =>
      ((page as { records?: { path: string }[] } | null)?.records ?? []).map(({ path }) => path);
    const shown = new Set(pathsOf(answer));
    const read = new Map(files.map((file) => [file.path, file.latestMomentId]));
    const mine = (path: string) => {
      const own = made.get(path);
      return !!own && (read.has(path) ? read.get(path) === own.momentId : !own.listed);
    };
    const added = new Set(pathsOf(again).filter((path) => !shown.has(path) && mine(path)));
    if (added.size === 0) return false;
    const page = again as { records: { path: string }[] };
    const records = page.records.filter(({ path }) => !added.has(path));
    return hash({ ...page, records }) === hash(answer);
  };
  // `token` is for all of them. `rest` leaves out what this app made here and nobody changed since.
  const filesToken = (files: readonly CollectionFile[]) => {
    const all: string[][] = [];
    const rest: string[][] = [];
    const paths = new Set<string>();
    for (const file of files) {
      paths.add(file.path);
      const own = made.get(file.path);
      if (own) own.listed = true;
      all.push([file.path, file.sha256]);
      if (own?.momentId !== file.latestMomentId) rest.push([file.path, file.sha256]);
    }
    for (const [path, own] of made) if (own.listed && !paths.has(path)) rest.push([path, "gone"]);
    return { token: hash(all), rest: hash(rest) };
  };
  return async (publicationId, action, input, signal, activated, visitor) => {
    const run = () => backend.request(publicationId, action, input, signal, activated, visitor);
    const { authorityRevision, ...asked } = (input ?? {}) as Invoke & { authorityRevision: number };
    if (action === "create") {
      const creation = writeData(onData, run, (receipt) => {
        const { path, momentId } = receipt as { path: string; momentId: string };
        if (!made.has(path)) made.set(path, { momentId, listed: false });
        return null;
      });
      const settled = creation.catch(() => {}).finally(() => creating.delete(settled));
      creating.add(settled);
      return creation;
    }
    if (action === "list") {
      const at = (lastAt = Math.max(Date.now(), lastAt + 1));
      const before = held;
      const answer = await run();
      // After the answer, so the app never waits for it.
      const compare = async (files: Promise<readonly CollectionFile[]>, turn: Promise<unknown>) => {
        const all = await files;
        await turn;
        await Promise.all(creating);
        const last = held;
        const { token, rest } = (held = filesToken(all));
        const from = rest === last?.rest ? last.token : rest;
        // The files may have changed since the answer. One that is still the same holds for them now.
        let now = rest === before?.rest;
        if (!now) {
          const again = await run();
          await Promise.all(creating);
          now = hash(again) === hash(answer) || onlyMade(answer, again, all);
        }
        onData({
          kind: "read",
          dataset: "files",
          ...named("list", asked),
          answer: hash(answer),
          token: now ? token : hash([before?.token, token]),
          ...(now && from !== token ? { from } : {}),
          at,
        });
      };
      if (collectionFiles)
        turn = compare(look(publicationId, authorityRevision), turn).catch(() => {});
      return answer;
    }
    if (action !== "invoke" && action !== "query") return run();
    const found =
      typeof asked.operation === "string"
        ? operation?.(
            publicationId,
            authorityRevision,
            asked.operation,
            asked.dataset as string | undefined,
          )
        : null;
    if (!found) return run();
    // Someone the owner views the app as gets other answers than the owner does.
    const dataset = visitor ? `${found.dataset}:${visitor.user?.appUserId ?? ""}` : found.dataset;
    const ended = asking(dataset);
    if (!found.readOnly)
      return writeData(
        onData,
        () => run().finally(ended),
        (answer) => ({
          dataset,
          revision: (answer as { revision?: unknown } | null)?.revision,
        }),
      );
    const answer = await run();
    const data = readData(dataset, asked, answer, ended());
    if (data) onData(data);
    return answer;
  };
}
