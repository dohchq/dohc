import type { FileChange } from "@dohc/workspace-contracts/phone-reads";
import { expect, it } from "vitest";
import type { View, ViewState } from "../../server/workspaceData";
import { onScreen, widgetChanges } from "./changes";

const by = { kind: "agent", name: "Scout", yours: true } as const;

function setup(seen?: Record<string, string>) {
  const held = new Map<string, unknown>(seen ? [["widgetsSeen2", seen]] : []);
  let saves = 0;
  const changes = widgetChanges({
    state: <T>(view: View<T>): ViewState<T> => ({
      value: (held.get(view.id) as T | undefined) ?? null,
      loading: false,
      problem: null,
      failures: 0,
    }),
    save: (view, value) => {
      saves += 1;
      held.set(view.id, value);
    },
  });
  const take = (answer: Record<string, FileChange | undefined>) =>
    changes.take(new Map(Object.entries(answer)));
  return { ...changes, take, seen: () => held.get("widgetsSeen2"), saves: () => saves };
}

it("records a first look without showing anything", () => {
  const s = setup();
  s.take({ a: { id: "1", by }, b: { id: "1" }, list: undefined });
  expect([s.change("a"), s.change("b"), s.change("list")]).toEqual([null, null, null]);
  expect(s.seen()).toEqual({ a: "1", b: "1" });
  expect(s.saves()).toBe(1);
  s.take({ a: { id: "1", by }, b: { id: "1" } });
  expect(s.saves()).toBe(1);
});

it("shows a change until it has been on screen, and lands it once", () => {
  const s = setup({ a: "1", b: "1" });
  s.take({ a: { id: "2", by }, b: { id: "2" } });
  expect(s.change("a")).toMatchObject({ by, landed: false });
  expect(s.seen()).toEqual({ a: "1", b: "1" });
  // Only `a` was on screen, so only its mark moves.
  expect(s.saw(["a", "elsewhere"])).toBe(true);
  expect(s.saw(["a"])).toBe(false);
  expect(s.seen()).toEqual({ a: "2", b: "1" });
  // It stays marked through this visit, and through a read that says the same.
  s.take({ a: { id: "2", by }, b: { id: "2" } });
  expect(s.change("a")).toMatchObject({ landed: true });
  // Another change to a widget already marked changes its words, not its motion.
  s.take({ a: { id: "3" } });
  expect(s.change("a")).toMatchObject({ id: "3", landed: true });
  expect(s.change("a")).not.toHaveProperty("by");
  expect(s.unseen("a")).toBe(true);
  expect(s.seen()).toMatchObject({ a: "2" });
  expect(s.saw(["a"])).toBe(false);
  expect(s.seen()).toMatchObject({ a: "3" });
});

it("tells what changed from the change last seen, however many follow while the mark shows", () => {
  const s = setup({ a: "1" });
  s.take({ a: { id: "2" } });
  expect(s.change("a")).toMatchObject({ since: "1" });
  s.saw(["a"]);
  s.rest();
  s.take({ a: { id: "3" } });
  s.saw(["a"]);
  expect(s.change("a")).toMatchObject({ id: "3", since: "1" });
  // The next visit starts from what this one showed.
  s.left();
  s.take({ a: { id: "4" } });
  expect(s.change("a")).toMatchObject({ since: "3" });
});

it("starts afresh after the app leaves, but for what was never on screen", () => {
  const s = setup({ a: "1", b: "1" });
  s.take({ a: { id: "2" }, b: { id: "2" } });
  s.saw(["a"]);
  s.left();
  expect(s.change("a")).toBeNull();
  expect(s.change("b")).toMatchObject({ landed: false });
  s.take({ a: { id: "2" }, b: { id: "2" } });
  expect(s.change("a")).toBeNull();
  s.take({ a: { id: "3" } });
  expect(s.change("a")).toMatchObject({ landed: false });
});

it("lands a newer change again once something has covered the canvas, and keeps the old one still", () => {
  const s = setup({ a: "1", b: "1" });
  s.take({ a: { id: "2" }, b: { id: "2" } });
  s.saw(["a", "b"]);
  s.rest();
  expect(s.saw(["a", "b"])).toBe(false);
  s.take({ a: { id: "3" }, b: { id: "2" } });
  expect(s.change("a")).toMatchObject({ landed: false });
  expect(s.saw(["a", "b"])).toBe(true);
  expect(s.change("b")).toMatchObject({ landed: false });
  // One that arrives off screen before the app leaves still lands on the next look.
  s.take({ a: { id: "4" } });
  s.rest();
  s.left();
  expect(s.change("b")).toBeNull();
  expect(s.saw(["a"])).toBe(true);
});

it("never marks this person's own change, and drops one that is gone or was opened", () => {
  const s = setup({ a: "1", b: "1", c: "1", d: "1" });
  s.take({ a: { id: "2" }, b: { id: "2" }, c: { id: "2" }, d: { id: "2" } });
  s.take({ a: { id: "3", by: { kind: "you" } }, b: undefined });
  s.saw(["c"]);
  s.opened("c");
  expect([s.change("a"), s.change("b"), s.change("c")]).toEqual([null, null, null]);
  // Opening work whose change never showed doesn't use the change up.
  s.opened("d");
  expect(s.change("d")).not.toBeNull();
  expect(s.seen()).toEqual({ a: "3", b: "1", c: "2", d: "1" });
});

it("counts a web page as closed with the sheet it came from, though it never says so", async () => {
  const s = setup({ a: "1" });
  s.take({ a: { id: "2" } });
  let settle = () => {};
  const page = s.browse(() => new Promise<void>((resolve) => void (settle = resolve)));
  expect(s.browsing()).toBe(true);
  expect(s.saw(["a"])).toBe(false);
  s.sheetClosed();
  expect(s.browsing()).toBe(false);
  // The next page is its own: the first one's late answer doesn't close it.
  const next = s.browse(() => new Promise<void>(() => {}));
  settle();
  await page;
  expect(s.browsing()).toBe(true);
  s.sheetClosed();
  expect(s.saw(["a"])).toBe(true);
  void next;
});

it("keeps the 2,000 marks set last", () => {
  const s = setup(Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`r${i}`, "1"])));
  s.take({ r0: { id: "2", by: { kind: "you" } }, fresh: { id: "1" } });
  const seen = s.seen() as Record<string, string>;
  expect(Object.keys(seen)).toHaveLength(2000);
  expect(seen).toMatchObject({ r0: "2", fresh: "1" });
  expect(seen).not.toHaveProperty("r1");
});

it("counts a row as looked at once half of it, or half the screen, shows", () => {
  const screen = { y: 100, height: 600 };
  expect(onScreen({ y: 650, height: 100 }, screen)).toBe(true);
  expect(onScreen({ y: 660, height: 100 }, screen)).toBe(false);
  expect(onScreen({ y: 40, height: 100 }, screen)).toBe(false);
  expect(onScreen({ y: -500, height: 2000 }, screen)).toBe(true);
  expect(onScreen({ y: 0, height: 100 }, { y: 0, height: 0 })).toBe(false);
});
