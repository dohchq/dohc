// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppData } from "../../ipc/bridgeContract";
import { SeenCanvas } from "./seen";
import { createSparks, type SparkList } from "./sparks";
import { drawSpark } from "./widgetSpark";

let test = 0;
const list = (id: string, tableId = "sales", datasetId = "shop"): SparkList => ({
  id,
  path: "Shop.dohc",
  datasetId,
  tableId,
});
let lists: SparkList[];
let tables: Record<number, string[] | null>;
let draw: ReturnType<typeof vi.fn<(from: string, to: string) => void>>;
let dataset: ReturnType<typeof vi.fn>;
let seen: SeenCanvas;
let sparks: ReturnType<typeof createSparks>;

beforeEach(() => {
  vi.useFakeTimers();
  lists = [list("list")];
  tables = { 5: ["sales"], 6: ["sales"], 7: ["sales"] };
  draw = vi.fn();
  dataset = vi.fn(async (ask: { action: string; beforeRevision: number }) => {
    if (ask.action === "describe")
      return { kind: "description", dataset: { tables: [{ tableId: "sales" }] } };
    const revision = ask.beforeRevision - 1;
    const tableIds = tables[revision];
    return {
      kind: "history",
      entries:
        tableIds === undefined
          ? []
          : [{ revision, changesetBytes: 9, ...(tableIds && { tableIds }) }],
    };
  });
  sparks = createSparks({
    api: { dataset } as never,
    workspaceId: "home",
    lists: () => lists,
    draw,
  });
  seen = new SeenCanvas("home", `spark-${(test += 1)}`);
  seen.sparks = sparks;
});
afterEach(() => {
  sparks.clear();
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

const shows = (id: string, revision: number, name: string) => {
  vi.advanceTimersByTime(1);
  const asked = performance.now();
  vi.advanceTimersByTime(1);
  seen.list(
    id,
    { operationId: "read", input: {} },
    {
      result: { rows: [{ id: 1, version: revision, values: { name } }], nextCursor: null },
      revision,
      asked,
    },
  );
};
let write = 0;
const saves = (revision: number, more: object = {}) => {
  const id = `write-${(write += 1)}`;
  seen.app("app", { kind: "write", id } as AppData);
  seen.app("app", {
    kind: "wrote",
    id,
    saved: { dataset: "shop", revision, ...more },
  } as AppData);
};
const soon = () => vi.advanceTimersByTimeAsync(10);

it("goes from the app to the list its save changed, whichever is heard of first", async () => {
  shows("list", 4, "a");
  saves(5);
  await soon();
  expect(draw).not.toHaveBeenCalled();
  shows("list", 5, "b");
  await soon();
  expect(draw.mock.calls).toEqual([["app", "list"]]);
  await vi.advanceTimersByTimeAsync(1_000);
  shows("list", 6, "c");
  saves(6);
  await soon();
  expect(draw).toHaveBeenCalledTimes(2);
});

it("says nothing for someone else's change, a repeat, or a list that looks the same", async () => {
  shows("list", 4, "a");
  shows("list", 5, "b");
  await soon();
  saves(5, { replayed: true });
  await soon();
  // Its own save was before what the list last showed differently.
  saves(4);
  // This one is in a part the list doesn't show.
  saves(6);
  seen.list(
    "list",
    { operationId: "read", input: {} },
    {
      result: { rows: [{ id: 1, version: 5, values: { name: "b" } }], nextCursor: null },
      revision: 6,
    },
  );
  await soon();
  expect(draw).not.toHaveBeenCalled();
  expect(dataset).not.toHaveBeenCalled();
});

it("asks History which table it was", async () => {
  lists = [list("list"), list("other", "stock")];
  for (const id of ["list", "other"]) shows(id, 4, "a");
  saves(5);
  // Someone else changed the other table in the meantime.
  for (const id of ["list", "other"]) shows(id, 6, "b");
  await soon();
  expect(draw.mock.calls).toEqual([["app", "list"]]);
});

it("reaches a server's list where it has one table, and stays off where History has no answer", async () => {
  tables = { 5: null };
  shows("list", 4, "a");
  saves(5);
  shows("list", 5, "b");
  await soon();
  expect(draw).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  dataset.mockRejectedValue(new Error("offline"));
  saves(6);
  shows("list", 6, "c");
  await soon();
  expect(draw).toHaveBeenCalledTimes(1);
});

it("joins a burst, and goes to every widget that shows the list", async () => {
  lists = [list("list"), list("again")];
  for (const id of ["list", "again"]) shows(id, 4, "a");
  for (const revision of [5, 6, 7]) saves(revision);
  for (const id of ["list", "again"]) shows(id, 7, "b");
  await soon();
  expect(draw.mock.calls).toEqual([
    ["app", "list"],
    ["app", "again"],
  ]);
});

it("finds a save in a list read in parts, whichever part it was in", async () => {
  const part = (column: string, revision: number, names: string[]) =>
    seen.list(
      "list",
      { operationId: "read", input: { column } },
      {
        result: {
          rows: names.map((name, at) => ({ id: column + at, version: 1, values: { name } })),
          nextCursor: null,
        },
        revision,
      },
    );
  part("todo", 4, ["a"]);
  part("done", 4, []);
  saves(5);
  // Another table changed between the two reads. A late answer says nothing.
  tables[6] = ["stock"];
  part("todo", 5, ["a"]);
  part("todo", 4, ["a"]);
  part("done", 6, ["new"]);
  await soon();
  expect(draw).toHaveBeenCalledTimes(1);
});

it("starts over when the list was restored to an earlier revision", async () => {
  seen.local = true;
  shows("list", 4, "a");
  shows("list", 7, "b");
  saves(6);
  sparks.clear();
  shows("list", 4, "a");
  // Its revision is used again, in a part the list doesn't show.
  saves(5);
  await soon();
  expect(draw).not.toHaveBeenCalled();
  shows("list", 5, "c");
  await soon();
  expect(draw).toHaveBeenCalledTimes(1);
});

it("forgets a save from before a restore", async () => {
  seen.local = true;
  shows("list", 4, "a");
  saves(5);
  shows("list", 3, "a");
  shows("list", 5, "someone else");
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("starts over whoever finds the restore first, at whatever revision", async () => {
  seen.local = true;
  lists = [list("list"), list("again")];
  // The app's own save finds it, at a revision a list already showed.
  shows("list", 4, "a");
  shows("list", 5, "b");
  saves(5, { back: true });
  await soon();
  expect(draw).not.toHaveBeenCalled();
  // A list finds it, at the same revision as an unmatched save. The other list starts over too.
  shows("again", 6, "a");
  shows("again", 8, "b");
  saves(6);
  shows("list", 4, "b");
  shows("list", 6, "someone else");
  sparks.saved("app", "shop", 7);
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("starts over when the list's own write finds the restore", async () => {
  seen.local = true;
  shows("list", 4, "a");
  saves(6);
  shows("list", 7, "a");
  vi.advanceTimersByTime(1);
  seen.writing("list")([{ id: 1, revision: 4, replayed: false } as never]);
  shows("list", 6, "someone else");
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("forgets what a list showed after a minute, and when it is removed", async () => {
  shows("list", 4, "a");
  shows("list", 5, "b");
  await vi.advanceTimersByTimeAsync(60_000);
  saves(5);
  await soon();
  expect(dataset).not.toHaveBeenCalled();
  let answer!: (value: object) => void;
  dataset.mockImplementationOnce(() => new Promise((done) => (answer = done)));
  saves(6);
  shows("list", 6, "c");
  // Removed, brought back and changed again, all before History answers.
  lists = [];
  sparks.keep(new Set(["app"]));
  lists = [list("list")];
  sparks.keep(new Set(["app", "list"]));
  shows("list", 7, "d");
  answer({ kind: "history", entries: [{ revision: 6, changesetBytes: 9, tableIds: ["sales"] }] });
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("says nothing for what changed while the list showed another search", async () => {
  const search = (text: string, revision: number, names: string[]) =>
    seen.list(
      "list",
      { operationId: "read", input: { search: text }, look: text },
      {
        result: {
          rows: names.map((name) => ({ id: name, version: 1, values: { name } })),
          nextCursor: null,
        },
        revision,
      },
    );
  search("milk", 4, []);
  search("tea", 4, []);
  // An agent adds milk. Then the app adds coffee, which neither search shows.
  search("tea", 5, []);
  saves(6);
  search("tea", 6, []);
  search("milk", 6, ["milk"]);
  await soon();
  expect(draw).not.toHaveBeenCalled();
  // From here on it counts again.
  saves(7);
  search("milk", 7, ["milk", "oat milk"]);
  await soon();
  expect(draw).toHaveBeenCalledTimes(1);
});

it("says nothing for a sale made while the list was removed", async () => {
  shows("list", 4, "a");
  lists = [];
  sparks.keep(new Set(["app"]));
  // Another list of the same Collection is still there.
  lists = [list("other", "stock")];
  saves(5);
  lists = [list("other", "stock"), list("list")];
  sparks.keep(new Set(["app", "other", "list"]));
  shows("list", 5, "b");
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("forgets a save whose widget was removed, even if Undo brings it back", async () => {
  let answer!: (value: object) => void;
  dataset.mockImplementationOnce(() => new Promise((done) => (answer = done)));
  shows("list", 4, "a");
  saves(5);
  shows("list", 5, "b");
  sparks.keep(new Set(["list"]));
  sparks.keep(new Set(["app", "list"]));
  answer({ kind: "history", entries: [{ revision: 5, changesetBytes: 9, tableIds: ["sales"] }] });
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

it("forgets a save when its canvas leaves the screen, and after a minute", async () => {
  shows("list", 4, "a");
  saves(5);
  sparks.clear();
  shows("list", 5, "b");
  saves(6);
  await vi.advanceTimersByTimeAsync(60_000);
  shows("list", 6, "c");
  await soon();
  expect(draw).not.toHaveBeenCalled();
});

function stage(boxes: Record<string, [number, number, number, number]>, scale = 1) {
  const rect = ([x, y, width, height]: [number, number, number, number]) =>
    ({ left: x, top: y, width, height, right: x + width, bottom: y + height }) as DOMRect;
  const root = document.createElement("div");
  const plane = document.createElement("div");
  root.className = "cv-stage";
  root.append(plane);
  document.body.append(root);
  root.getBoundingClientRect = plane.getBoundingClientRect = () => rect([0, 0, 1000, 800]);
  Object.defineProperty(plane, "offsetWidth", { value: 1000 / scale });
  for (const [id, box] of Object.entries(boxes)) {
    const card = document.createElement("article");
    card.className = "cv-card";
    card.dataset.cvId = id;
    card.getBoundingClientRect = () => rect(box);
    plane.append(card);
  }
  return plane;
}

it("draws only between two widgets that can both be seen, and takes itself away", () => {
  const running: Animation[] = [];
  const animate = vi.fn(() => {
    const animation = {} as Animation;
    running.push(animation);
    return animation;
  });
  Element.prototype.animate = animate as never;
  try {
    const plane = stage({
      a: [0, 0, 200, 300],
      b: [400, 0, 200, 300],
      touching: [200, 0, 200, 300],
      away: [2000, 0, 200, 300],
    });
    drawSpark(plane, "a", "away");
    expect(animate).not.toHaveBeenCalled();
    drawSpark(plane, "a", "b");
    expect(plane.querySelectorAll(".cv-spark")).toHaveLength(1);
    expect(plane.querySelectorAll(".cv-spark-edge")).toHaveLength(2);
    for (const animation of running) animation.onfinish?.({} as AnimationPlaybackEvent);
    expect(plane.children).toHaveLength(4);
    drawSpark(plane, "a", "touching");
    expect(plane.querySelectorAll(".cv-spark")).toHaveLength(0);
    expect(plane.querySelectorAll(".cv-spark-edge")).toHaveLength(2);
    for (const animation of running) animation.onfinish?.({} as AnimationPlaybackEvent);
    // Far out, a small widget is all there, though it measures a hair under its size.
    const far = stage(
      { a: [0, 0, 40, 30], tiny: [400, 300.3, 24, 19.2], none: [0, 0, 0, 0] },
      0.12,
    );
    drawSpark(far, "a", "none");
    expect(far.querySelectorAll(".cv-spark-edge")).toHaveLength(0);
    drawSpark(far, "a", "tiny");
    expect(far.querySelectorAll(".cv-spark")).toHaveLength(1);
    // Another widget lies over the list, so the spark would seem to be about that one.
    const under = stage({ a: [0, 0, 200, 300], b: [400, 0, 200, 300], over: [390, 0, 300, 400] });
    document.elementFromPoint = (x) => under.children[x >= 390 ? 2 : 0]!;
    drawSpark(under, "a", "b");
    drawSpark(under, "b", "a");
    expect(under.children).toHaveLength(3);
    drawSpark(under, "a", "over");
    expect(under.querySelectorAll(".cv-spark")).toHaveLength(1);
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    // Two that reach far below the screen: it crosses where it can be seen.
    const tall = stage({ a: [0, 100, 200, 5000], b: [400, 100, 200, 5000] });
    drawSpark(tall, "a", "b");
    expect(parseFloat(tall.querySelector<HTMLElement>(".cv-spark")!.style.top)).toBeLessThan(800);
    for (const animation of running) animation.onfinish?.({} as AnimationPlaybackEvent);
    // Without motion, both edges still say it.
    document.documentElement.dataset.systemReducedMotion = "true";
    drawSpark(plane, "a", "b");
    expect(plane.querySelectorAll(".cv-spark")).toHaveLength(0);
    expect(plane.querySelectorAll(".cv-spark-edge")).toHaveLength(2);
  } finally {
    delete document.documentElement.dataset.systemReducedMotion;
    delete (Element.prototype as { animate?: unknown }).animate;
  }
});
