import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { deleteAccountRows } from "../server/keptStore";
import { keptDisk } from "../server/testKeptDisk";
import type { SketchDraft } from "./sketchDelta";
import { canvasFor, createSketchDrafts, draftFor, type SketchDrafts } from "./sketchDrafts";

const account = (userId: string, current = () => true) =>
  ({ origin: "https://example.test", userId, isCurrent: current }) as unknown as SignIn;
const stroke = (id: string) => ({
  id,
  type: "freedraw",
  version: 1,
  versionNonce: 1,
  isDeleted: false,
});
const draft = (...ids: string[]): SketchDraft => ({
  elements: ids.map(stroke),
  base: Object.fromEntries(ids.map((id) => [id, null])),
});

const home = (drafts: SketchDrafts, signIn: SignIn) => drafts.read(signIn, "home", "sketch");
/** A canvas that had these strokes unsaved. */
const canvas = (...had: string[]) => canvasFor(draft(...had), true);
const write = (drafts: SketchDrafts, signIn: SignIn, value: SketchDraft | null) =>
  drafts.write(signIn, "home", "sketch", value, canvas("one", "two", "late", "theirs"));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("keeps each sketch's changes across a launch, for its own account and workspace", async () => {
  const disk = keptDisk();
  const first = createSketchDrafts({
    store: disk.launch(),
    held: () => false,
    hasRoom: () => true,
  });
  const me = account("a");
  write(first, me, draft("one"));
  write(first, me, draft("two"));
  expect(await first.count(me)).toBe(1);
  disk.crash();
  const again = createSketchDrafts({
    store: disk.launch(),
    held: () => false,
    hasRoom: () => true,
  });
  expect(await home(again, me)).toEqual(draft("two"));
  expect(await again.read(me, "studio", "sketch")).toBeNull();
  expect(await home(again, account("b"))).toBeNull();
  write(again, me, { elements: [], base: {} });
  expect(await again.count(me)).toBe(0);
});

it("tries a failed write again, and reads what it still has to write", async () => {
  const disk = keptDisk();
  const drafts = createSketchDrafts({
    store: disk.launch(),
    held: () => false,
    hasRoom: () => true,
  });
  const me = account("a");
  write(drafts, me, draft("one"));
  await drafts.count(me);
  disk.failWrites = /sketch_drafts/;
  write(drafts, me, draft("two"));
  write(drafts, me, null);
  drafts.write(me, "home", "other", draft("three"), canvas());
  drafts.write(me, "home", "third", draft("four"), canvas());
  expect(await home(drafts, me)).toBeNull();
  expect(await drafts.count(me)).toBe(2);
  const onDisk = () => disk.sql("SELECT object_id FROM sketch_drafts ORDER BY object_id");
  expect(onDisk()).toEqual([{ object_id: "sketch" }]);
  disk.failWrites = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(onDisk()).toEqual([{ object_id: "other" }, { object_id: "third" }]);
});

it("Sign out deletes them, and nothing is added after it", async () => {
  const disk = keptDisk();
  const store = disk.launch();
  let held = false;
  let current = true;
  const me = account("a", () => current);
  const drafts = createSketchDrafts({ store, held: () => held, hasRoom: () => true });
  write(drafts, me, draft("one"));
  write(drafts, account("b"), draft("theirs"));
  await drafts.count(me);
  held = true;
  await store.transaction((sql) => deleteAccountRows(sql, me));
  write(drafts, me, draft("late"));
  await drafts.count(me);
  held = false;
  current = false;
  await vi.advanceTimersByTimeAsync(5_000);
  const back = account("a");
  expect(await home(drafts, back)).toBeNull();
  expect(await drafts.count(back)).toBe(0);
  expect(await drafts.count(account("b"))).toBe(1);
});

it("rejects a row it can't read rather than calling it none", async () => {
  const disk = keptDisk();
  const drafts = createSketchDrafts({
    store: disk.launch(),
    held: () => false,
    hasRoom: () => true,
  });
  write(drafts, account("a"), draft("one"));
  await drafts.count(account("a"));
  disk.sql(`UPDATE sketch_drafts SET draft = '{"elements":[{}],"base":{}}'`);
  await expect(home(drafts, account("a"))).rejects.toThrow();
});

/** The sketch open twice: `lower` had only the stroke `x`, and `upper` drew `y` too. */
function twice() {
  const disk = keptDisk();
  const me = account("a");
  let room = true;
  const start = () =>
    createSketchDrafts({ store: disk.launch(), held: () => false, hasRoom: () => room });
  let drafts = start();
  const writer =
    (...had: string[]) =>
    (value: SketchDraft | null) =>
      drafts.write(me, "home", "sketch", value, canvas(...had));
  return {
    disk,
    me,
    drafts: () => drafts,
    lower: writer("x"),
    upper: writer("x", "y"),
    fill: () => (room = false),
    relaunch() {
      disk.crash();
      drafts = start();
    },
    /** The row as it is once every write asked for so far has run. */
    async row() {
      await drafts.count(me);
      const [row] = disk.sql("SELECT draft FROM sketch_drafts");
      return row ? JSON.parse(String(row.draft)) : null;
    },
  };
}
const ASIDE = { ...draft("x"), aside: draft("y") };

it("sets aside a stroke that the canvas writing never had, for the next to open alone", async () => {
  const { drafts, lower, me, relaunch, row, upper } = twice();
  upper(draft("x", "y"));
  await row();
  lower(draft("x"));
  expect(await row()).toEqual(ASIDE);
  lower(null);
  expect(await row()).toEqual({ ...draft(), aside: draft("y") });
  expect(await drafts().count(me)).toBe(1);
  relaunch();
  const kept = await home(drafts(), me);
  expect(draftFor(kept, true)).toEqual(draft("y"));
  expect(draftFor(kept, false)).toBeNull();
  upper(null);
  expect(await row()).toBeNull();
});

it("sets aside no stroke that was erased or saved, or that the canvas writing has too", async () => {
  const { drafts, lower, me, row, upper } = twice();
  const cases: [SketchDraft, () => void][] = [
    [{ ...draft("x"), elements: [{ ...stroke("x"), version: 2 }] }, () => lower(draft("x"))],
    [
      { ...draft("x", "y"), elements: [stroke("x"), { ...stroke("y"), isDeleted: true }] },
      () => lower(draft("x")),
    ],
    [draft("x", "y"), () => upper(draft("x"))],
  ];
  for (const [before, next] of cases) {
    upper(before);
    await row();
    next();
    expect(await row()).toEqual(draft("x"));
  }
  upper(draft("x", "y"));
  await row();
  lower(draft("x"));
  await row();
  drafts().onServer(me, "home", "sketch", [stroke("y")]);
  expect(await home(drafts(), me)).toEqual(draft("x"));
  // What a canvas read before that, and loads only now.
  expect(drafts().current(me, "home", "sketch", ASIDE)).toEqual(draft("x"));
  lower(draft("x"));
  expect(await row()).toEqual(draft("x"));
});

it("sets aside changes to saved strokes, with what they were changed from", async () => {
  const { drafts, lower, me, row, upper } = twice();
  const changed = [
    { ...stroke("saved"), version: 2 },
    { ...stroke("erased"), version: 2, isDeleted: true },
    { ...stroke("unheard"), version: 2 },
  ];
  const aside = { elements: changed, base: { saved: "1", erased: "1", unheard: "" } };
  upper(aside);
  await row();
  lower(draft("x"));
  expect(await row()).toEqual({ ...draft("x"), aside });
  drafts().onServer(me, "home", "sketch", [stroke("saved"), stroke("erased")]);
  expect(draftFor(await home(drafts(), me), true)).toEqual({
    elements: [stroke("x"), ...changed],
    base: { x: null, ...aside.base },
  });
  drafts().onServer(me, "home", "sketch", changed);
  expect(await home(drafts(), me)).toEqual(draft("x"));
});

it.each([true, false])(
  "never writes over another canvas's draft for strokes it was only given (kept.db works: %s)",
  async (works) => {
    const { disk, drafts, lower, me, row, upper } = twice();
    upper(draft("x", "y"));
    await row();
    lower(null);
    await row();
    const given = await home(drafts(), me);
    const alone = canvasFor(given, true);
    const post = (value: SketchDraft | null) => drafts().write(me, "home", "sketch", value, alone);
    if (!works) disk.failWrites = /sketch_drafts/;
    // Another canvas, above it, was given nothing.
    drafts().write(me, "home", "sketch", draft("above"), canvas());
    post(draftFor(given, true));
    expect(await home(drafts(), me)).toMatchObject(draft("above"));
    post(null);
    expect(await home(drafts(), me)).toMatchObject(draft("above"));
    disk.failWrites = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await row()).toEqual(draft("above"));
    post(draft("z"));
    expect(await row()).toEqual({ ...draft("z"), aside: draft("above") });
  },
);

it("keeps changes to a stroke it was given set aside, so they never replace another canvas's draft", async () => {
  let room = true;
  const drafts = createSketchDrafts({
    store: keptDisk().launch(),
    held: () => false,
    hasRoom: () => room,
  });
  const me = account("a");
  const moved = (version: number): SketchDraft => ({
    elements: [{ ...stroke("given"), version }],
    base: { given: null },
  });
  const edit: SketchDraft = {
    elements: [{ ...stroke("saved"), version: 2 }],
    base: { saved: '["saved",1,1]' },
  };
  const lower = canvasFor({ elements: [], base: {}, aside: draft("given") }, true);
  drafts.write(me, "home", "sketch", moved(2), lower);
  expect(await home(drafts, me)).toEqual({ elements: [], base: {}, aside: moved(2) });
  drafts.write(me, "home", "sketch", edit, canvas());
  // Another device changes the same saved stroke. The server can send one without a version.
  const { version: _, ...unversioned } = stroke("given");
  drafts.onServer(me, "home", "sketch", [
    { ...stroke("saved"), version: 3 },
    unversioned as ReturnType<typeof stroke>,
  ]);
  drafts.write(me, "home", "sketch", moved(3), lower);
  expect(await home(drafts, me)).toEqual({ ...edit, aside: moved(3) });
  drafts.write(me, "home", "sketch", null, lower);
  expect(await home(drafts, me)).toEqual(edit);
  room = false;
  drafts.write(me, "home", "sketch", moved(4), lower);
  expect(await home(drafts, me)).toEqual(edit);
  // Once the server has it, a change to it is one to a saved stroke, so another device's newer one doesn't end it.
  room = true;
  drafts.onServer(me, "home", "sketch", [{ ...stroke("given"), version: 9 }]);
  drafts.write(me, "home", "sketch", moved(5), lower);
  const aside = { ...moved(5), base: { given: "" } };
  expect(await home(drafts, me)).toEqual({ ...edit, aside });
  // The page says so too, once it has been shown that the server has it.
  const heard = { ...moved(6), base: { given: "" } };
  drafts.write(me, "home", "sketch", heard, lower);
  expect(await home(drafts, me)).toEqual({ ...edit, aside: heard });
  // Without room to set it aside, it's kept as any canvas's own change is.
  room = false;
  drafts.write(me, "home", "sketch", moved(7), lower);
  expect(await home(drafts, me)).toEqual(moved(7));
});

it("drops every revision its canvas had of a change set aside once a Save has it", async () => {
  const drafts = createSketchDrafts({
    store: keptDisk().launch(),
    held: () => false,
    hasRoom: () => true,
  });
  const me = account("a");
  const edit = (id: string, version: number): SketchDraft => ({
    elements: [{ ...stroke(id), version }],
    base: { [id]: "1" },
  });
  const kept = { elements: [], base: {}, aside: edit("saved", 2) };
  const lower = canvasFor(kept, true);
  drafts.write(me, "home", "sketch", edit("saved", 3), lower);
  drafts.onServer(me, "home", "sketch", [{ ...stroke("saved"), version: 4 }], {
    elements: edit("saved", 3).elements,
    canvas: lower,
  });
  expect(await home(drafts, me)).toBeNull();
  expect(drafts.current(me, "home", "sketch", kept)).toEqual({ elements: [], base: {} });
  const conflict = { ...kept, aside: edit("other", 2) };
  expect(drafts.current(me, "home", "sketch", conflict)).toEqual(conflict);
});

it("keeps only the canvas's own draft while the phone is almost full", async () => {
  const { drafts, fill, lower, me, row, upper } = twice();
  upper(draft("x", "y"));
  await row();
  lower(draft("x"));
  expect(await row()).toEqual(ASIDE);
  fill();
  expect(await home(drafts(), me)).toEqual(draft("x"));
  lower(draft("x"));
  expect(await row()).toEqual(draft("x"));
});

it.each(["is almost full", "has seen the stroke on the server"])(
  "reads and counts what a waiting write will leave when the phone %s",
  async (why) => {
    const { disk, drafts, fill, lower, me, row, upper } = twice();
    if (why === "is almost full") fill();
    else drafts().onServer(me, "home", "sketch", [stroke("y")]);
    disk.failWrites = /sketch_drafts/;
    upper(draft("x", "y"));
    lower(draft("x"));
    expect(await home(drafts(), me)).toEqual(draft("x"));
    lower(null);
    expect(await home(drafts(), me)).toBeNull();
    expect(await drafts().count(me)).toBe(0);
    disk.failWrites = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await row()).toBeNull();
  },
);

it.each([
  ["fails", null],
  ["fails to commit", false],
  ["commits, though it says it failed", true],
])("sets a stroke aside when the write that had it %s", async (_, lands) => {
  const { disk, drafts, lower, me, relaunch, row, upper } = twice();
  if (lands === null) disk.failWrites = /sketch_drafts/;
  else disk.failCommits = { match: /sketch_drafts/, lands };
  upper(draft("x", "y"));
  await row();
  lower(draft("x"));
  await row();
  expect(await home(drafts(), me)).toEqual(ASIDE);
  disk.failWrites = null;
  disk.failCommits = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await row()).toEqual(ASIDE);
  relaunch();
  expect(await home(drafts(), me)).toEqual(ASIDE);
});

it("sets a stroke aside when it was written during another write's commit", async () => {
  const { disk, lower, row, upper } = twice();
  lower(draft("x"));
  await row();
  const release = disk.holdCommits();
  lower(draft("x"));
  await vi.waitFor(() => expect(disk.waiting()).toBe(1));
  upper(draft("x", "y"));
  lower(draft("x"));
  release();
  expect(await row()).toEqual(ASIDE);
});

it("writes a canvas's draft over a row it can't read, and ignores strokes set aside that it can't", async () => {
  const { disk, drafts, lower, me, row, upper } = twice();
  for (const damage of [
    () => (disk.failReads = /SELECT draft FROM sketch_drafts/),
    () => disk.sql("UPDATE sketch_drafts SET draft = '{'"),
  ]) {
    upper(draft("x", "y"));
    await row();
    damage();
    lower(draft("x"));
    expect(await row()).toEqual(draft("x"));
    disk.failReads = null;
  }
  disk.sql("UPDATE sketch_drafts SET draft = json_set(draft, '$.aside', json('[{}]'))");
  expect(await home(drafts(), me)).toEqual(draft("x"));
});
