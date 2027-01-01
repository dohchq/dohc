import { expect, it, vi } from "vitest";
import type { Bounds, CanvasView, Card, Layout } from "../../canvasLayout";
import { changeView, moveCards, removeCard, restoreCard } from "../../canvasPlacement";
import { createCanvasUndo, type SavedThreads, type Step, type ThreadChange } from "./canvasUndo";
import { newCanvas } from "./canvasStore";
import { replacePicture, type Picture } from "./pictureWall";

const at = (x: number, y = 0): Bounds => ({ x, y, width: 300, height: 200 });
const card = (id: string, x: number) => ({ id, reference: "doc:" + id, bounds: at(x), z: 1 });

function setup(ids = ["a", "b"]) {
  let layout = {
    ...newCanvas("Shop"),
    cards: ids.map((id, i) => card(id, i * 400)),
  } as Layout;
  const canvas = layout.id;
  const open = new Set<string>();
  const undo = createCanvasUndo({} as never);
  const desk = {
    edit: vi.fn((_: string, change: (layout: Layout) => Layout) => {
      const next = change(layout);
      const changed = next !== layout;
      layout = next;
      return changed;
    }),
    isOpen: (_: string, id: string) => open.has(id),
    saveThreads: vi.fn(
      async (_c: string, threads: readonly ThreadChange[], _to: string): Promise<SavedThreads> => ({
        done: [...threads],
        failed: [],
      }),
    ),
    settleLists: vi.fn((_c: string, _: Step, _to: string) => undefined),
    refuse: vi.fn(),
    show: vi.fn(),
  };
  undo.desk = desk;
  // Someone else's change, which this history doesn't keep.
  const elsewhere = (change: (layout: Layout) => Layout) => void (layout = change(layout));
  const does = (change: (layout: Layout) => Layout, more: Partial<Step> = {}) => {
    const before = layout;
    layout = change(layout);
    const step: Step = { threads: [], cards: undo.changes(before, layout), ...more };
    undo.record(canvas, step);
    return step;
  };
  const move = (id: string, x: number, more?: Partial<Step>) =>
    does((l) => moveCards(l, new Map([[id, at(x)]])), more);
  const xs = () => Object.fromEntries(layout.cards.map((c) => [c.id, c.bounds.x]));
  return {
    undo,
    desk,
    open,
    elsewhere,
    does,
    move,
    xs,
    layout: () => layout,
    back: (only?: Step) => undo.run(canvas, "before", only),
    forward: () => undo.run(canvas, "after"),
    canvas,
  };
}

const saves = (until: (saved: () => void) => void) =>
  new Promise<SavedThreads>((resolve) => until(() => resolve({ done: [], failed: [] })));
// Every step here is saved at once, so only the queue's own promises are left to settle.
const settled = () => new Promise((resolve) => setTimeout(resolve));

it("undoes and redoes moves in order, and a new change ends Redo", async () => {
  const { move, back, forward, xs } = setup();
  expect(back()).toBe(false);
  move("a", 50);
  move("b", 900);
  back();
  await settled();
  expect(xs()).toEqual({ a: 50, b: 400 });
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
  forward();
  await settled();
  expect(xs()).toEqual({ a: 50, b: 400 });
  move("a", 70);
  expect(forward()).toBe(false);
  expect(xs()).toEqual({ a: 70, b: 400 });
});

it("passes over a step someone else has changed since, and undoes the one before it", async () => {
  const { move, back, elsewhere, xs, desk, layout } = setup();
  move("a", 50);
  move("b", 900);
  elsewhere((l) => moveCards(l, new Map([["b", at(1200)]])));
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 1200 });
  // Only the step that changed something is shown.
  expect(desk.show).toHaveBeenCalledTimes(1);
  expect(desk.refuse).not.toHaveBeenCalled();
  // One Undo that can change nothing at all says so on what it was for.
  const gone = move("a", 70);
  elsewhere((l) => moveCards(l, new Map([["a", at(1200)]])));
  back();
  await settled();
  expect(desk.refuse).toHaveBeenCalledExactlyOnceWith(layout().id, gone);
});

it("keeps a size chosen elsewhere when it takes back a move", async () => {
  const { move, back, elsewhere, layout } = setup(["a"]);
  move("a", 50);
  elsewhere((l) => moveCards(l, new Map([["a", { ...at(50), width: 640 }]])));
  back();
  await settled();
  expect(layout().cards[0]!.bounds).toEqual({ ...at(0), width: 640 });
});

it("brings a removed widget back, and leaves an added one alone while it is open", async () => {
  const { does, back, forward, open, xs } = setup();
  does((l) => removeCard(l, "a"));
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
  forward();
  await settled();
  expect(xs()).toEqual({ b: 400 });

  does((l) => restoreCard(l, card("c", 800) as never));
  open.add("c");
  back();
  await settled();
  // The removal before it is undone instead.
  expect(xs()).toEqual({ a: 0, b: 400, c: 800 });
});

it("undoes and redoes removing browsers and newer cards that share references", async () => {
  const { does, back, forward, elsewhere, layout } = setup([]);
  const page = { reference: "browser", browser: { url: "https://example.com/" } };
  const newer = { reference: "future", payload: { keep: true } };
  const cards = [page, newer, page, newer].map((source, i) => ({
    ...card(crypto.randomUUID(), i * 400),
    ...source,
  }));
  elsewhere((l) => ({ ...l, cards }));
  does((l) => ({ ...l, cards: [] }));
  back();
  await settled();
  expect(layout().cards).toEqual(cards);
  forward();
  await settled();
  expect(layout().cards).toEqual([]);
});

it("leaves an equivalent widget added before Undo alone through Redo", async () => {
  const { does, back, forward, elsewhere, layout } = setup([]);
  const first = { ...card("a", 0), reference: "a".repeat(43) };
  const other = { ...card("b", 400), reference: "b".repeat(43) };
  const replacement = { ...first, id: "c", bounds: at(800) };
  elsewhere((l) => ({ ...l, cards: [first, other] }));
  does((l) => ({ ...l, cards: [] }));
  elsewhere((l) => ({ ...l, cards: [replacement] }));
  back();
  await settled();
  expect(layout().cards).toEqual([replacement, other]);
  forward();
  await settled();
  expect(layout().cards).toEqual([replacement]);
});

it("points a widget back at what it showed without moving it", async () => {
  const { does, back, forward, elsewhere, layout } = setup([]);
  const first = { ...card("a", 0), reference: "a".repeat(43), sticky: true as const };
  const other = { ...card("b", 400), reference: "b".repeat(43) };
  const target: Picture = { ...first, source: { kind: "file", path: "Sunrise.jpg" } };
  const chosen = "c".repeat(43);
  elsewhere((l) => ({ ...l, cards: [first, other] }));
  // An agent can move the frame or place the candidate while Keep resolves its reference.
  const moved = moveCards(layout(), new Map([["a", at(40)]]));
  expect(replacePicture(moved, target, chosen)).toBe(moved);
  expect(replacePicture(layout(), target, other.reference)).toBe(layout());
  const step = does((l) => replacePicture(l, target, chosen));
  expect(step.cards).toHaveLength(1);
  expect(layout().cards).toEqual([{ ...first, reference: chosen }, other]);
  expect(replacePicture(layout(), target, "d".repeat(43))).toBe(layout());
  elsewhere((l) => moveCards(l, new Map([["a", at(90)]])));
  back();
  await settled();
  expect(layout().cards[0]).toMatchObject({ ...first, bounds: at(90), z: 2 });
  forward();
  await settled();
  expect(layout().cards[0]).toMatchObject({ reference: chosen, bounds: at(90) });
});

it("takes back a run of arrow key presses at once, until another widget or a drag comes between", async () => {
  const { move, back, xs } = setup();
  for (const x of [8, 16, 24]) move("a", x, { nudge: true });
  move("b", 408, { nudge: true });
  move("b", 500);
  back();
  await settled();
  expect(xs()).toEqual({ a: 24, b: 408 });
  back();
  await settled();
  expect(xs()).toEqual({ a: 24, b: 400 });
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
});

it("undoes only a notice's own step, once", async () => {
  const { does, move, back, xs } = setup();
  const dismiss = vi.fn();
  const removal = does((l) => removeCard(l, "a"), { dismiss });
  move("b", 900);
  back(removal);
  await settled();
  expect(xs()).toEqual({ a: 0, b: 900 });
  expect(dismiss).toHaveBeenCalledTimes(1);
  back(removal);
  await settled();
  expect(xs()).toEqual({ a: 0, b: 900 });
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
});

it("waits for a thread still being saved, and passes over one that has moved since", async () => {
  const { undo, desk, canvas, back, move, xs } = setup();
  move("a", 50);
  const thread = { linkId: "t", before: at(0), after: at(700) };
  let saved = () => {};
  undo.record(
    canvas,
    { cards: [], threads: [thread] },
    saves((r) => (saved = r)),
  );
  back();
  await settled();
  expect(desk.saveThreads).not.toHaveBeenCalled();
  desk.saveThreads.mockResolvedValueOnce({ done: [], failed: [] });
  saved();
  await settled();
  expect(desk.saveThreads).toHaveBeenCalledExactlyOnceWith(canvas, [thread], "before");
  expect(xs()).toEqual({ a: 0, b: 400 });
});

it("redoes only what Undo took back", async () => {
  const { does, back, forward, elsewhere, xs } = setup();
  does((l) =>
    moveCards(
      l,
      new Map([
        ["a", at(50)],
        ["b", at(900)],
      ]),
    ),
  );
  elsewhere((l) => moveCards(l, new Map([["b", at(1200)]])));
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 1200 });
  // Back where the step began, but not by Undo.
  elsewhere((l) => moveCards(l, new Map([["b", at(400)]])));
  forward();
  await settled();
  expect(xs()).toEqual({ a: 50, b: 400 });
});

it("leaves an added or returned widget that was moved since", async () => {
  const { does, back, forward, elsewhere, xs } = setup(["a"]);
  does((l) => restoreCard(l, card("c", 800) as never));
  elsewhere((l) => moveCards(l, new Map([["c", at(820)]])));
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, c: 820 });
  does((l) => removeCard(l, "a"));
  back();
  await settled();
  elsewhere((l) => moveCards(l, new Map([["a", at(30)]])));
  forward();
  await settled();
  expect(xs()).toEqual({ a: 30, c: 820 });
});

it("leaves a step made while Undo waited for a save, which ends Redo", async () => {
  const { undo, canvas, back, forward, move, xs } = setup();
  move("a", 50);
  let saved = () => {};
  const thread = { linkId: "t", before: at(0), after: at(700) };
  undo.record(
    canvas,
    { cards: [], threads: [thread] },
    saves((r) => (saved = r)),
  );
  back();
  back();
  move("b", 900);
  saved();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 900 });
  expect(forward()).toBe(false);
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
});

it("redoes at once after an Undo that still waits", async () => {
  const { undo, desk, canvas, back, forward } = setup();
  let saved = () => {};
  const thread = { linkId: "t", before: at(0), after: at(700) };
  undo.record(
    canvas,
    { cards: [], threads: [thread] },
    saves((r) => (saved = r)),
  );
  expect(back()).toBe(true);
  expect(forward()).toBe(true);
  saved();
  await settled();
  expect(desk.saveThreads.mock.calls.map(([, , to]) => to)).toEqual(["before", "after"]);
});

it("keeps a thread whose save failed for another try", async () => {
  const { undo, desk, canvas, back, forward, does, xs } = setup();
  const [t, u] = ["t", "u"].map((linkId) => ({ linkId, before: at(0), after: at(700) }));
  does((l) => moveCards(l, new Map([["a", at(50)]])), { threads: [t!, u!] });
  desk.saveThreads.mockResolvedValueOnce({ done: [t!], failed: [u!] });
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
  back();
  await settled();
  expect(desk.saveThreads).toHaveBeenLastCalledWith(canvas, [u], "before");
  forward();
  await settled();
  expect(desk.saveThreads).toHaveBeenLastCalledWith(canvas, [u], "after");
  forward();
  await settled();
  expect(desk.saveThreads).toHaveBeenLastCalledWith(canvas, [t], "after");
  expect(xs()).toEqual({ a: 50, b: 400 });
  expect(undo.run(canvas, "after")).toBe(false);
});

it("forgets arrow key presses that end where they began", async () => {
  const { move, back, xs } = setup();
  move("b", 900);
  for (const x of [8, 0]) move("a", x, { nudge: true });
  back();
  await settled();
  expect(xs()).toEqual({ a: 0, b: 400 });
});

it("keeps a saved move of a thread when the press after it could not be saved", async () => {
  const { undo, desk, canvas, back } = setup();
  const right = { linkId: "t", before: at(0), after: at(8) };
  const left = { linkId: "t", before: at(8), after: at(0) };
  const press = (thread: ThreadChange, saved: SavedThreads) =>
    undo.record(canvas, { cards: [], threads: [thread], nudge: true }, Promise.resolve(saved));
  press(right, { done: [right], failed: [] });
  press(left, { done: [], failed: [left] });
  back();
  await settled();
  expect(desk.saveThreads).toHaveBeenCalledExactlyOnceWith(canvas, [right], "before");
});

it("leaves a list that was filtered since, but not one that filled in its own field", async () => {
  const { does, back, forward, elsewhere, layout } = setup([]);
  const list = (name: string) => ({
    ...card("c", 0),
    reference: name.repeat(43),
    view: { kind: "board" },
  });
  const view = (next: object) => elsewhere((l) => changeView(l, "c", next as CanvasView));
  const shown = () => layout().cards.map((c) => c.reference[0]);
  does((l) => restoreCard(l, list("A") as Card));
  view({ kind: "board", field: "status" });
  does((l) => ({ ...l, cards: [list("B")] }) as Layout);
  view({ kind: "board", field: "status", search: "pears" });
  back(); // Nothing it may take back, neither the change of list nor the widget.
  await settled();
  expect(shown()).toEqual(["B"]);

  does((l) => ({ ...l, cards: [list("C")] }) as Layout);
  view({ kind: "board", field: "status" });
  back();
  await settled();
  expect(shown()).toEqual(["B"]);
  forward();
  await settled();
  expect(shown()).toEqual(["C"]);
});

it("undoes a second press from where the thread was saved, once the first could not be", async () => {
  const { undo, desk, canvas, back } = setup();
  const first = { linkId: "t", before: at(0), after: at(8) };
  // The second press starts where the first one showed the thread.
  const second = { linkId: "t", before: at(8), after: at(16) };
  const press = (thread: ThreadChange, saved: SavedThreads) =>
    undo.record(canvas, { cards: [], threads: [thread], nudge: true }, Promise.resolve(saved));
  press(first, { done: [], failed: [first] });
  press(second, { done: [second], failed: [] });
  back();
  await settled();
  const [, threads] = desk.saveThreads.mock.calls[0]!;
  expect(threads).toEqual([{ linkId: "t", before: at(0), after: at(16) }]);
  // And a press back to where it was saved leaves nothing to undo.
  desk.saveThreads.mockClear();
  const back8 = { linkId: "u", before: at(8), after: at(0) };
  const lost = { linkId: "u", before: at(0), after: at(8) };
  press(lost, { done: [], failed: [lost] });
  press(back8, { done: [back8], failed: [] });
  back();
  await settled();
  expect(desk.saveThreads).not.toHaveBeenCalled();
});

it("leaves a web page whose saved start page changed since", async () => {
  const { does, back, forward, elsewhere, layout } = setup([]);
  const page = (url: string) =>
    ({ ...card("c", 0), reference: "browser", browser: { url } }) as Card;
  elsewhere((l) => restoreCard(l, page("https://example.com/")));
  does((l) => removeCard(l, "c"));
  back();
  await settled();
  elsewhere((l) => ({ ...l, cards: [page("https://example.com/seeds")] }));
  forward();
  await settled();
  expect(layout().cards).toEqual([page("https://example.com/seeds")]);
});

it("keeps a search saved between two presses of an arrow key", async () => {
  const { move, back, elsewhere, layout } = setup([]);
  const list = { ...card("c", 0), reference: "A".repeat(43) } as Card;
  elsewhere((l) => restoreCard(l, list));
  const view = { kind: "table", search: "pears" } as const;
  move("c", 8, { nudge: true });
  elsewhere((l) => changeView(l, "c", view));
  move("c", 16, { nudge: true });
  for (const x of [8, 0]) {
    back();
    await settled();
    expect(layout().cards[0]).toMatchObject({ view, bounds: at(x) });
  }
});

it("keeps the newest hundred steps", async () => {
  const { move, back, xs } = setup(["a"]);
  for (let i = 1; i <= 105; i++) move("a", i);
  let undone = 0;
  while (back()) {
    undone++;
    await settled();
  }
  expect(undone).toBe(100);
  expect(xs()).toEqual({ a: 5 });
});

it("forgets every step, one waiting for a save too, and takes its notice away", async () => {
  const { undo, move, back, forward, xs, canvas, layout } = setup();
  const dismiss = vi.fn();
  move("a", 50, { dismiss });
  let saved = () => {};
  const before = layout();
  undo.record(
    canvas,
    { threads: [], cards: undo.changes(before, before) },
    saves((done) => (saved = done)),
  );
  back();
  undo.clear();
  expect(dismiss).toHaveBeenCalledOnce();
  saved();
  await settled();
  expect(back()).toBe(false);
  expect(forward()).toBe(false);
  expect(xs()).toEqual({ a: 50, b: 400 });
});

it("takes a board's list with it on Undo and brings it back on Redo", async () => {
  const { desk, does, back, forward, elsewhere, layout } = setup();
  const list = { datasetId: "list" } as Step["list"];
  const step = does((l) => ({ ...l, cards: [...l.cards, card("board", 900)] }), { list });
  const sides = () => desk.settleLists.mock.calls.map(([, , to]) => to);
  back(step);
  expect(layout().cards.map((c) => c.id)).toEqual(["a", "b"]);
  forward();
  await vi.waitFor(() => expect(layout().cards.map((c) => c.id)).toEqual(["a", "b", "board"]));
  expect(sides()).toEqual(["before", "after"]);
  // A board that stays on the canvas keeps its list.
  elsewhere((l) => moveCards(l, new Map([["board", at(2000)]])));
  back();
  await vi.waitFor(() => expect(desk.refuse).toHaveBeenCalled());
  expect(sides()).toEqual(["before", "after"]);
});
