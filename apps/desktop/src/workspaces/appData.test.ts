import { afterEach, expect, it, vi } from "vitest";
import type { AppData } from "../ipc/bridgeContract";
import { watchedRequest, type CollectionFile } from "./appData";
import type { LocalAppLaunchBackend } from "./localAppLaunch";

afterEach(() => void vi.useRealTimers());

function app(answers: Partial<Record<"invoke" | "list" | "create", () => unknown>>) {
  const events: AppData[] = [];
  const state = { files: [] as CollectionFile[] };
  const backend = {
    request: async (_id: string, action: "invoke" | "list" | "create") => answers[action]!(),
    operation: (_id: string, _revision: number, name: string) =>
      name === "unknown" ? null : { dataset: "trips", readOnly: name === "trips.list" },
    collectionFiles: async () => state.files,
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  return {
    events,
    state,
    invoke: (operation: string, input: unknown = {}) =>
      request("p", "invoke", { authorityRevision: 1, idempotencyKey: "k", operation, input }),
    create: () => request("p", "create", { authorityRevision: 1 }),
    async list() {
      const count = events.length;
      await request("p", "list", { authorityRevision: 1, limit: 50 });
      await expect.poll(() => events.length).toBe(count + 1);
      return (events.at(-1) as { token: string }).token;
    },
  };
}
const file = (path: string, text: string, moment = text): CollectionFile => ({
  path,
  sha256: text,
  latestMomentId: moment,
});

it("names a read by what it asked, and never by its words", async () => {
  let result: unknown = [{ note: "secret" }];
  const { events, invoke } = app({ invoke: () => ({ result, revision: 7, replayed: false }) });
  await invoke("trips.list", { q: "private" });
  await invoke("trips.list", { q: "private" });
  result = [];
  await invoke("trips.list", { q: "private" });
  await invoke("trips.list", { q: "other" });
  await Promise.all([invoke("trips.list"), invoke("trips.list")]);
  const reads = events as Extract<AppData, { kind: "read" }>[];
  expect(reads.map(({ kind }) => kind)).toEqual(Array(6).fill("read"));
  expect(reads[0]).toEqual(reads[1]);
  expect(reads[2]).toEqual({ ...reads[0], answer: reads[2]!.answer });
  expect(reads[2]!.answer).not.toBe(reads[0]!.answer);
  expect(reads[3]!.read).not.toBe(reads[0]!.read);
  expect(JSON.stringify(events)).not.toMatch(/secret|private|trips.list/);
});

it("says a write is out, and where it was saved, whether or not the app said it only reads", async () => {
  const { events, invoke } = app({ invoke: () => ({ result: null, revision: 8 }) });
  await invoke("trips.add");
  const { id } = events[0] as { id: string };
  expect(events).toEqual([
    { kind: "write", id },
    { kind: "wrote", id, saved: { dataset: "trips", revision: 8 } },
  ]);
});

it("ends a refused write with nothing saved", async () => {
  const { events, invoke } = app({
    invoke: () => {
      throw new Error("Refused.");
    },
  });
  await expect(invoke("trips.add")).rejects.toThrow("Refused.");
  expect(events).toEqual([
    { kind: "write", id: expect.any(String) },
    { kind: "wrote", id: expect.any(String) },
  ]);
  await expect(invoke("unknown")).rejects.toThrow("Refused.");
  expect(events).toHaveLength(2);
});

it("tells an outside change to a document Collection from a record the app made", async () => {
  const at = { path: "notes/mine.md", momentId: "mine" };
  const { events, state, list, create } = app({
    list: () => ({ records: [] }),
    create: () => at,
  });
  const from = () => (events.at(-1) as { from?: string }).from;
  state.files = [file("notes/a.md", "a1")];
  const start = await list();
  expect(await list()).toBe(start);
  await create();
  state.files = [file("notes/a.md", "a1"), file(at.path, "text", "mine")];
  const made = await list();
  expect(made).not.toBe(start);
  expect(from()).toBe(start);
  expect(await list()).toBe(made);
  state.files = [file("notes/a.md", "a1"), file(at.path, "edited")];
  const edited = await list();
  expect([start, made]).not.toContain(edited);
  expect([start, made]).not.toContain(from());
  state.files = [file("notes/a.md", "a1")];
  expect(await list()).toBe(start);
  expect([made, edited]).not.toContain(from());
});

it("gives a list that changed as it was read a token of its own, and one that did not the files' token", async () => {
  let answer = "old";
  const { state, list } = app({
    list: () => {
      const now = answer;
      answer = "new";
      return now;
    },
  });
  state.files = [file("notes/a.md", "a1")];
  const between = await list();
  const after = await list();
  expect(after).not.toBe(between);
  expect(await list()).toBe(after);
  state.files = [file("notes/a.md", "a2")];
  const changed = await list();
  expect(changed).not.toBe(after);
  expect(await list()).toBe(changed);
});

it("answers a list before it looks at the files", async () => {
  const events: AppData[] = [];
  let scan!: (files: CollectionFile[]) => void;
  const backend = {
    request: async () => "answer",
    collectionFiles: () => new Promise((done) => (scan = done)),
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  expect(await request("p", "list", { authorityRevision: 1 })).toBe("answer");
  expect(events).toEqual([]);
  await vi.waitFor(() => scan([]));
  await expect.poll(() => events.length).toBe(1);
});

const reads = (events: AppData[]) => events as { read: string; like?: string }[];
const asks = async (input: (now: Date) => unknown, ...times: string[]) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { events, invoke } = app({ invoke: () => ({ result: null, revision: 7 }) });
  for (const time of times) {
    vi.setSystemTime(new Date(time));
    await invoke("trips.list", input(new Date()));
  }
  return reads(events);
};

it.each([
  ["a moment", (now: Date) => ({ at: now.toISOString() })],
  ["milliseconds", (now: Date) => ({ at: now.getTime() })],
  ["seconds", (now: Date) => ({ at: Math.floor(now.getTime() / 1_000) })],
])("names a read that asks about now the same way each time, given as %s", async (_, input) => {
  const [first, second] = await asks(input, "2026-03-04T10:20:30.400", "2026-03-05T17:01:02.003");
  expect(second).toEqual(first);
  expect(first).not.toHaveProperty("like");
});

const local = (now: Date, days: number, ...time: number[]) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, ...(time as [number]));
it.each([
  [
    "dates",
    (now: Date) => ({
      day: `${now.getFullYear()}-0${now.getMonth() + 1}-0${now.getDate()}`,
    }),
  ],
  [
    "the start and end of a day",
    (now: Date) => ({
      from: local(now, 0, 0).toISOString(),
      to: local(now, 0, 23, 59, 59, 999).getTime(),
    }),
  ],
])("knows today's read from yesterday's, given as %s", async (_, input) => {
  const [first, second] = await asks(input, "2026-03-04T10:20:30", "2026-03-05T17:01:02");
  expect(second!.read).not.toBe(first!.read);
  expect(second!.like).toBe(first!.like);
  const [other] = await asks(() => ({ day: "2026-03-09", from: 5 }), "2026-03-04T10:20:30");
  expect(other!.like).not.toBe(first!.like);
});

it("leaves an input with no time in it alone", async () => {
  const [read] = await asks(
    () => ({ id: 12, q: "2026", page: [1, null, true] }),
    "2026-03-04T10:20",
  );
  expect(read).not.toHaveProperty("like");
});

it("names a read that asks about this minute the same way before and after half of it", async () => {
  const [first, second] = await asks(
    (now) => ({ at: Math.floor(now.getTime() / 60_000) * 60_000 }),
    "2026-03-04T10:20:05",
    "2026-03-04T10:21:45",
  );
  expect(second).toEqual(first);
});

it("looks at the files once for the lists that end while it looks", async () => {
  const events: AppData[] = [];
  const scans: ((files: CollectionFile[]) => void)[] = [];
  const backend = {
    request: async () => "answer",
    collectionFiles: () => new Promise((done) => scans.push(done)),
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  const list = () => request("p", "list", { authorityRevision: 1 });
  await list();
  await expect.poll(() => scans.length).toBe(1);
  await Promise.all([list(), list(), list()]);
  scans[0]!([]);
  await expect.poll(() => scans.length).toBe(2);
  scans[1]!([]);
  await expect.poll(() => events.length).toBe(4);
  expect(scans).toHaveLength(2);
});

it("knows a read about this minute at midnight, and today's in the first minute of the day", async () => {
  const minute = (now: Date) => ({ at: Math.floor(now.getTime() / 60_000) * 60_000 });
  const day = (now: Date) => ({ from: local(now, 0, 0).toISOString() });
  const times = ["2026-03-04T23:59:30", "2026-03-05T00:00:30", "2026-03-05T00:01:30"];
  // Where a time is both, its place in the name leaves open which one is meant.
  const open = (name: string, times: string) => name.split(" ").slice(1).join(" ") === times;
  type Named = { read: string; like?: string };
  const [before, midnight, after] = (await asks(minute, ...times)) as Named[];
  expect(open(before!.read, "now")).toBe(true);
  expect(after).toEqual(before);
  const [yesterday, first, later] = (await asks(day, ...times)) as Named[];
  const today = yesterday!.like!.split(" ")[1]!;
  expect([midnight!.read, first!.read].every((name) => open(name, `${today}?`))).toBe(true);
  expect(later!.like).toBe(yesterday!.like);
  const mixed = (now: Date) => [minute(now), ...Array.from({ length: 4 }, () => minute(now))];
  const days = (now: Date) => [
    minute(now),
    ...Array.from({ length: 4 }, () => ({ at: +local(now, 0, 0) })),
  ];
  const [, both] = (await asks(mixed, ...times)) as Named[];
  const [late, early] = (await asks(days, ...times)) as Named[];
  expect(open(late!.read, `now ${Array(4).fill(today).join(" ")}`)).toBe(true);
  expect(early!.read).toBe(both!.read);
  expect(early!.read.split(" ")[0]).toBe(late!.read.split(" ")[0]);
});

it("counts two records the app made one after the other as its own, though the files are read later", async () => {
  const events: AppData[] = [];
  const scans: ((files: CollectionFile[]) => void)[] = [];
  const paths = ["notes/a.md", "notes/b.md"];
  const backend = {
    request: async (_id: string, action: string) =>
      action === "create" ? { path: paths[made++], momentId: "mine" } : events.length,
    collectionFiles: () => new Promise((done) => scans.push(done)),
  } as unknown as LocalAppLaunchBackend;
  let made = 0;
  const request = watchedRequest(backend, (event) => events.push(event));
  const list = () => request("p", "list", { authorityRevision: 1 });
  const looks = async (count: number) => expect.poll(() => scans.length).toBe(count);
  const [a, b] = paths.map((path) => file(path, "text", "mine")) as [
    CollectionFile,
    CollectionFile,
  ];
  await list();
  await looks(1);
  scans[0]!([]);
  await expect.poll(() => events.length).toBe(1);
  await request("p", "create", { authorityRevision: 1 });
  await list();
  await looks(2);
  await request("p", "create", { authorityRevision: 1 });
  await list();
  scans[1]!([a]);
  await looks(3);
  scans[2]!([a, b]);
  await expect.poll(() => events.filter(({ kind }) => kind === "read").length).toBe(3);
  const reads = events.filter(({ kind }) => kind === "read") as { token: string; from?: string }[];
  expect(reads[1]!.from).toBe(reads[0]!.token);
  expect(reads[2]!.from).toBe(reads[1]!.token);
});

it("does not take a read asked for before a write ended for a restored Collection", async () => {
  let answer!: (value: unknown) => void;
  let wrote!: (value: unknown) => void;
  const events: AppData[] = [];
  const backend = {
    request: (_id: string, _action: string, input: { operation: string }) =>
      input.operation === "trips.list"
        ? new Promise((done) => (answer = done))
        : new Promise((done) => (wrote = done)),
    operation: (_id: string, _revision: number, name: string) => ({
      dataset: "trips",
      readOnly: name === "trips.list",
    }),
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  const read = request("p", "invoke", { authorityRevision: 1, operation: "trips.list" });
  const write = request("p", "invoke", { authorityRevision: 1, operation: "trips.add" });
  // Both end at once, the write first.
  wrote({ result: null, revision: 5 });
  answer({ result: [], revision: 4 });
  await Promise.all([read, write]);
  const old = events.find(({ kind }) => kind === "read");
  expect(old).toMatchObject({ revision: 4 });
  expect(old).not.toHaveProperty("back");
});

it.each([
  ["the app made", "mine", true],
  ["someone else changed", "theirs", false],
])("knows a record %s between its first list and the look at the files", async (_, by, own) => {
  const events: AppData[] = [];
  const scans: ((files: CollectionFile[]) => void)[] = [];
  const records: { path: string; name: string }[] = [];
  const backend = {
    request: async (_id: string, action: string, input: { path?: string }) => {
      if (action === "list") return { records: [...records], nextPath: null };
      records.push({ path: input.path!, name: "text" });
      return { path: input.path, momentId: "mine" };
    },
    collectionFiles: () => new Promise((done) => scans.push(done)),
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  const create = (path: string) => request("p", "create", { authorityRevision: 1, path });
  const list = () => request("p", "list", { authorityRevision: 1 });
  const looks = async (count: number) => expect.poll(() => scans.length).toBe(count);
  const [a, b] = [file("a.md", "text", "mine"), file("b.md", "text", by)] as CollectionFile[];
  await create("a.md");
  await list();
  await looks(1);
  await create("b.md");
  if (!own) records[0]!.name = "theirs";
  await list();
  scans[0]!([a!]);
  await looks(2);
  scans[1]!([a!, b!]);
  await expect.poll(() => events.filter(({ kind }) => kind === "read").length).toBe(2);
  const [first, second] = events.filter(({ kind }) => kind === "read") as {
    token: string;
    from?: string;
  }[];
  expect(second!.from === first!.token).toBe(own);
});

it("says when a Collection was restored to before what the app already knew", async () => {
  let revision = 4;
  let replayed = false;
  const { events, invoke } = app({ invoke: () => ({ result: [], revision, replayed }) });
  const back = () => {
    const last = events.at(-1) as { back?: boolean; saved?: { back?: boolean } };
    return !!(last.back ?? last.saved?.back);
  };
  const answers = async (operation: string, at: number) => {
    revision = at;
    await invoke(operation);
    return back();
  };
  expect(await answers("trips.list", 4)).toBe(false);
  expect(await answers("trips.list", 0)).toBe(true);
  expect(await answers("trips.list", 0)).toBe(false);
  expect(await answers("trips.add", 1)).toBe(false);
  // A write always gets a later revision than what was read before it.
  expect(await answers("trips.add", 1)).toBe(true);
  expect(await answers("trips.list", 1)).toBe(false);
  replayed = true;
  expect(await answers("trips.add", 1)).toBe(false);
  expect(events.at(-1)).toMatchObject({ saved: { replayed: true } });
});
