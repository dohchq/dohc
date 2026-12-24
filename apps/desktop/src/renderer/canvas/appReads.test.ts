import { expect, it } from "vitest";
import {
  answered,
  AppReads,
  MAX_READS,
  ownWrite,
  readsDue,
  readsShown,
  type AppRead,
} from "./appReads";

const at = (revision: number, answer: string, read = "list", dataset = "d"): AppRead => ({
  dataset,
  read,
  answer,
  revision,
});
const token = (value: string, at: number, answer: string, read = "list"): AppRead => ({
  dataset: "docs",
  read,
  answer,
  token: value,
  at,
});
/** What a restart keeps. */
const restart = (reads: AppReads) => AppReads.parse(JSON.parse(JSON.stringify(reads)));
/** Answers reads of an app whose input holds the time, `count` of them. */
const clock = (reads: AppReads, revision: number, count: number, from = 0, limit = 4) => {
  let glows = 0;
  for (let i = from; i < from + count; i += 1) {
    if (!answered(reads, at(revision, "a" + i, "clock" + i), limit)) continue;
    glows += 1;
    readsShown(reads);
  }
  return glows;
};

it("marks an answer an outside change altered, once", () => {
  const reads: AppReads = {};
  expect(answered(reads, at(4, "a"))).toBe(false);
  expect(answered(reads, at(5, "a"))).toBe(false);
  expect(answered(reads, at(6, "b"))).toBe(true);
  readsShown(reads);
  expect(answered(reads, at(6, "b"))).toBe(false);
  expect(readsDue(reads)).toBe(false);
});

it("never marks an answer that changed with time alone, and compares the next change with it", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "none overdue"));
  expect(answered(reads, at(4, "one overdue"))).toBe(false);
  expect(answered(reads, at(4, "two overdue"))).toBe(false);
  expect(answered(reads, at(5, "two overdue"))).toBe(false);
  expect(answered(reads, at(6, "one overdue"))).toBe(true);
});

it("marks an outside change that lands together with a change of time", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "none overdue"));
  expect(answered(restart(reads), at(5, "one overdue, renamed"))).toBe(true);
});

it("keeps a mark that is due when time then changes the answer", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "a"));
  answered(reads, at(5, "b"));
  expect(answered(reads, at(5, "b later"))).toBe(false);
  expect(readsDue(restart(reads))).toBe(true);
});

it("stays quiet for this widget's writes, confirmed in any order, and across a restart", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "a"));
  ownWrite(reads, "d", 6);
  ownWrite(reads, "d", 5);
  expect(answered(restart(reads), at(6, "b"))).toBe(false);
  ownWrite(reads, "d", 8);
  expect(answered(reads, at(8, "c"))).toBe(true);
});

it("takes an answer from before an own write that arrives after it", () => {
  const reads: AppReads = {};
  ownWrite(reads, "d", 11);
  answered(reads, at(10, "a"));
  expect(answered(restart(reads), at(11, "b"))).toBe(false);
});

it("ignores an answer older than the one shown", () => {
  const reads: AppReads = {};
  answered(reads, at(5, "b"));
  expect(answered(reads, at(4, "a"))).toBe(false);
  expect(answered(reads, at(5, "b"))).toBe(false);
  expect(answered(reads, at(6, "a"))).toBe(true);
});

it("keeps many own writes from ever looking new", () => {
  const reads: AppReads = {};
  clock(reads, 1, 10);
  for (let revision = 2; revision <= 400; revision += 1) ownWrite(reads, "d", revision);
  expect(clock(reads, 400, 10, 10)).toBe(0);
});

it("never marks a clock in the input while nothing changes, and marks one outside change once", () => {
  const reads: AppReads = {};
  expect(clock(reads, 4, MAX_READS * 3, 0, MAX_READS)).toBe(0);
  expect(clock(reads, 5, MAX_READS * 3, MAX_READS * 3, MAX_READS)).toBe(1);
  expect(clock(restart(reads), 5, 100, MAX_READS * 6, MAX_READS)).toBe(0);
});

it("marks a dropped read whose data changed", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "a"), 4);
  clock(reads, 4, 10);
  expect(reads.d!.reads.some(([read]) => read === "list")).toBe(false);
  expect(answered(restart(reads), at(5, "b"), 4)).toBe(true);
});

it("marks a change that a read dropped second missed, when the first dropped had seen it", () => {
  const reads: AppReads = {};
  answered(reads, at(11, "a", "A"), 2);
  answered(reads, at(10, "b", "B"), 2);
  answered(reads, at(11, "c", "C"), 2);
  expect(answered(reads, at(11, "d", "D"), 2)).toBe(false);
  expect(answered(reads, at(11, "b2", "B"), 2)).toBe(true);
});

it("keeps Collections apart, and a busy one from pushing out a quiet one", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "a", "list", "quiet"), 4);
  clock(reads, 90, 20);
  expect(answered(reads, at(5, "b", "list", "quiet"), 4)).toBe(true);
  readsShown(reads);
  expect(clock(reads, 90, 20, 20)).toBe(0);
});

it("treats each change of token as a change, a return to an earlier one included", () => {
  const reads: AppReads = {};
  expect(answered(reads, token("A", 1, "a"))).toBe(false);
  expect(answered(reads, token("A", 2, "a later"))).toBe(false);
  expect(answered(reads, token("B", 3, "b"))).toBe(true);
  readsShown(reads);
  answered(reads, token("B", 4, "x", "other"), 1);
  expect(answered(restart(reads), token("A", 5, "a"), 1)).toBe(true);
});

it("does not take a late answer with an older token for a change", () => {
  const reads: AppReads = {};
  answered(reads, token("A", 1, "a"));
  answered(reads, token("B", 3, "b"));
  readsShown(reads);
  expect(answered(reads, token("A", 2, "a"))).toBe(false);
  expect(answered(reads, token("B", 4, "b"))).toBe(false);
  // A read first answered late still shows old content, so its next answer is news.
  expect(answered(reads, token("A", 2, "a", "other"))).toBe(false);
  expect(answered(reads, token("B", 5, "b", "other"))).toBe(true);
});

const dated = (revision: number, day: number, answer: string): AppRead => ({
  ...at(revision, answer, `day ${day}`),
  like: "today",
});

it("compares today's answer with yesterday's, though the date it asks for is another one", () => {
  const reads: AppReads = {};
  answered(reads, dated(4, 1, "none"));
  // The day changed and nothing else did.
  expect(answered(restart(reads), dated(4, 2, "one"))).toBe(false);
  // Someone changed it overnight.
  expect(answered(restart(reads), dated(5, 2, "one"))).toBe(true);
  // Looking back at a day already seen compares with that day.
  answered(reads, dated(4, 2, "two"));
  expect(answered(reads, dated(5, 1, "none"))).toBe(false);
});

it.each([1.5, -2, Number.MAX_VALUE, "4"])("drops a record with a damaged revision: %s", (bad) => {
  expect(AppReads.safeParse({ d: { reads: [["r", "a", bad]], own: [] } }).success).toBe(false);
});

it("counts a Collection as one from when it is read without a name", () => {
  const reads: AppReads = {};
  answered(reads, at(4, "a", "list", "trips"));
  expect(answered(reads, at(5, "b", "list", ""))).toBe(true);
  readsShown(reads);
  ownWrite(reads, "trips", 6);
  expect(answered(restart(reads), at(6, "c", "list", "trips"))).toBe(false);
  expect(answered(restart(reads), at(7, "d", "list", "trips"))).toBe(true);
});

it("marks what a restored Collection changed, and what changes after it", () => {
  const reads: AppReads = {};
  answered(reads, at(9, "b"));
  answered(reads, at(9, "x", "other"));
  expect(answered(reads, at(4, "a"))).toBe(false);
  expect(answered(reads, { ...at(4, "a"), back: true })).toBe(true);
  readsShown(reads);
  expect(answered(reads, at(4, "a"))).toBe(false);
  expect(answered(reads, at(4, "x", "other"))).toBe(false);
  expect(answered(reads, at(5, "c"))).toBe(true);
  expect(answered(restart(reads), { ...at(0, "none"), back: true })).toBe(true);
});

it("takes a record the app made quietly, and marks its deletion by someone else after a restart", () => {
  const reads: AppReads = {};
  answered(reads, token("t1", 1, "none"));
  expect(answered(reads, { ...token("t2", 2, "one"), from: "t1" } as AppRead)).toBe(false);
  expect(answered(restart(reads), token("t2", 3, "one"))).toBe(false);
  expect(answered(restart(reads), token("t1", 3, "none"))).toBe(true);
  // Something else changed as well.
  expect(answered(reads, { ...token("t4", 4, "three"), from: "t3" } as AppRead)).toBe(true);
});

it("compares a time that is both now and today with the one of them answered last", () => {
  const both = (revision: number, answer: string) => at(revision, answer, "r day?");
  const daily: AppReads = {};
  answered(daily, both(4, "old"));
  answered(daily, at(6, "today", "r day"));
  expect(answered(daily, both(7, "today"))).toBe(false);
  const clock: AppReads = {};
  answered(clock, both(4, "old"));
  answered(clock, at(6, "latest", "r now"));
  expect(answered(clock, both(7, "latest"))).toBe(false);
  expect(answered(clock, both(8, "newer"))).toBe(true);
  // The afternoon's answer is the later one, though nothing changed the Collection.
  const count: AppReads = {};
  answered(count, both(4, "1"));
  answered(count, at(4, "0", "r day"));
  expect(answered(count, both(5, "1"))).toBe(true);
  // Just before midnight and just after, where the days it could be differ.
  const over: AppReads = {};
  answered(over, at(4, "1", "r next?"));
  expect(answered(over, at(5, "2", "r day?"))).toBe(true);
  // Any number of them, each on its own, and only where the days are the same.
  const many = (first: string) => `r now ${first} ${Array(20).fill("day").join(" ")}`;
  const range: AppReads = {};
  answered(range, at(4, "1", many("day")));
  answered(range, at(4, "0", many("next")));
  expect(answered(range, at(5, "0", `r day?${" day?".repeat(21)}`))).toBe(true);
  expect(answered(range, at(5, "0", many("day")))).toBe(false);
  expect(answered(range, at(5, "2", many("next")))).toBe(true);
});
