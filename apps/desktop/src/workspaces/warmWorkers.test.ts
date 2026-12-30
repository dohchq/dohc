import { afterEach, expect, it, vi } from "vitest";
import { createWarmWorkers } from "./warmWorkers";

afterEach(() => void vi.useRealTimers());

it("keeps the two workers used last, each until five minutes after its last use", () => {
  vi.useFakeTimers();
  const keep = createWarmWorkers(),
    stopped: string[] = [];
  const add = (name: string) => keep(() => stopped.push(name));
  add("a");
  const useB = add("b");
  add("c");
  expect(stopped).toEqual(["a"]);
  // A used worker leaves, so it frees its place and its time ends.
  useB();
  vi.advanceTimersByTime(60_000);
  add("d");
  expect(stopped).toEqual(["a"]);
  vi.advanceTimersByTime(210_000);
  expect(stopped).toEqual(["a", "c"]);
  vi.advanceTimersByTime(60_000);
  expect(stopped).toEqual(["a", "c", "d"]);
});
