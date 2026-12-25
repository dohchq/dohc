import { expect, it } from "vitest";
import { createLiveBufferBudget, LiveConnectionLimitError } from "./liveConnection";

it("contains a principal reservation within its portion and does not charge a failed reservation", () => {
  const budget = createLiveBufferBudget(128 * 1024 * 1024),
    MiB = 1024 * 1024;
  const scopes: [string, number][] = [
    ["principal", 12 * MiB],
    ["share", 80 * MiB],
  ];
  const maximum = 12 * MiB;
  const release = budget.reserve(maximum, scopes);
  expect(() => budget.reserve(1, scopes)).toThrowError(LiveConnectionLimitError);
  expect(budget.usage()).toBe(maximum);
  const other = budget.reserve(4 * MiB, [
    ["other-person", 12 * MiB],
    ["other-share", 80 * MiB],
  ]);
  expect(budget.usage()).toBe(maximum + 4 * MiB);
  release();
  release();
  other();
  expect(budget.usage()).toBe(0);
  const all = budget.reserve(maximum, scopes);
  all();
  expect(budget.usage()).toBe(0);
});
