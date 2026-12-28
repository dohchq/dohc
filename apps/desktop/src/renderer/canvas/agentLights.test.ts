import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentLights, FRESH_MS, HOLD_MS, isFresh, showsFile } from "./agentLights";

let lights: ReturnType<typeof createAgentLights>;
beforeEach(() => {
  vi.useFakeTimers();
  lights = createAgentLights();
});
afterEach(() => {
  lights.dispose();
  vi.useRealTimers();
});
const lit = (key = "a") => lights.get(key).lit;

it("is dark, and tells nobody, until something happens", () => {
  const heard = vi.fn();
  lights.subscribe(heard);
  lights.live("a", "run", false);
  vi.advanceTimersByTime(HOLD_MS * 2);
  expect(lit()).toBe(false);
  expect(heard).not.toHaveBeenCalled();
});

it("lights live work for as long as it lasts, however long", () => {
  lights.live("a", "run", true);
  vi.advanceTimersByTime(HOLD_MS * 100);
  expect(lit()).toBe(true);
  expect(lit("b")).toBe(false);
  lights.live("a", "run", false);
  expect(lit()).toBe(false);
});

it("gives several agents one light, which goes out with the last", () => {
  const heard = vi.fn();
  lights.subscribe(heard);
  lights.live("a", "run", true);
  lights.live("a", "forward", true);
  lights.live("a", "run", false, true);
  expect(lights.get("a")).toEqual({ lit: true, succeeded: false });
  lights.live("a", "forward", false);
  expect(lights.get("a")).toEqual({ lit: false, succeeded: false });
  expect(heard).toHaveBeenCalledTimes(2);
});

it("says work succeeded only for work it saw live", () => {
  lights.live("a", "run", false, true);
  expect(lights.get("a").succeeded).toBe(false);
  lights.live("a", "run", true);
  lights.live("a", "run", false, true);
  expect(lights.get("a")).toEqual({ lit: false, succeeded: true });
  lights.live("a", "run", true);
  expect(lights.get("a").succeeded).toBe(false);
});

it("holds after a change, and longer after another", () => {
  lights.hold("a");
  vi.advanceTimersByTime(HOLD_MS - 1);
  lights.hold("a");
  vi.advanceTimersByTime(HOLD_MS - 1);
  expect(lit()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(lights.get("a")).toEqual({ lit: false, succeeded: false });
});

it("keeps the hold when live work ends without success, and ends both with success", () => {
  lights.live("a", "run", true);
  lights.hold("a");
  lights.live("a", "run", false);
  expect(lit()).toBe(true);
  lights.live("a", "run", true);
  lights.live("a", "run", false, true);
  expect(lights.get("a")).toEqual({ lit: false, succeeded: true });
});

it("says a save once, ends the hold it finishes, and leaves live work lit", () => {
  const heard = vi.fn();
  const stop = lights.onSaved(heard);
  lights.saved("new");
  expect(lit("new")).toBe(false);
  lights.hold("a");
  lights.saved("a", true);
  expect(lights.get("a")).toEqual({ lit: false, succeeded: false });
  lights.live("b", "run", true);
  lights.saved("b");
  expect(lit("b")).toBe(true);
  expect(heard.mock.calls).toEqual([
    ["new", false],
    ["a", true],
    ["b", false],
  ]);
  stop();
  lights.saved("a");
  expect(heard).toHaveBeenCalledTimes(3);
});

it("leaves no timer behind", () => {
  lights.hold("a");
  lights.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("counts a change as just made by its own time, either side of now", () => {
  expect(isFresh(1_000_000 - FRESH_MS, 1_000_000)).toBe(true);
  expect(isFresh(1_000_000 + FRESH_MS, 1_000_000)).toBe(true);
  expect(isFresh(1_000_000 - FRESH_MS - 1, 1_000_000)).toBe(false);
  expect(isFresh(1_000_000 + FRESH_MS + 1, 1_000_000)).toBe(false);
});

it.each([
  ["file", "Notes/a.md", "Notes/a.md", true],
  ["file", "Notes/a.md", "Notes/b.md", false],
  ["file", "Leads/collection.yaml", "Leads/Ana.md", true],
  ["file", "Leads/collection.yaml", "Leads/2026/Ana.md", true],
  ["file", "Leads/collection.yaml", "Leads2/Ana.md", false],
  ["file", "collection.yaml", "Ana.md", true],
  ["app", "apps/till", "apps/till/app.tsx", true],
  ["app", "apps/till", "apps/tills/app.tsx", false],
  ["app", ".", "app.tsx", true],
] as const)("%s widget on %s, change to %s: %s", (kind, widget, changed, shows) => {
  expect(showsFile(kind, widget, changed)).toBe(shows);
});
