import { documentWords } from "@dohc/interface-words/documents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerError } from "../server/client";
import { PAGE_PEOPLE_EVERY_MS, watchPagePeople, type PagePeople } from "./pagePeople";

const sam: PagePeople = { names: ["Sam"], more: 0 };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function watch(read: (signal: AbortSignal) => Promise<PagePeople>) {
  const shown: (PagePeople | null)[] = [];
  const reads = vi.fn(read);
  const end = watchPagePeople({ read: reads, show: (people) => void shown.push(people) });
  return { shown, reads, end, wait: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

describe("who else has the page open", () => {
  it("reads at once, then ten seconds after each answer", async () => {
    const page = watch(async () => sam);
    await page.wait(0);
    expect(page.shown).toEqual([sam]);
    await page.wait(PAGE_PEOPLE_EVERY_MS - 1);
    expect(page.reads).toHaveBeenCalledTimes(1);
    await page.wait(1);
    expect(page.reads).toHaveBeenCalledTimes(2);
    page.end();
  });

  it("shows nobody after a read that failed, and asks again", async () => {
    const answers = [() => sam, () => Promise.reject(new ServerError("offline")), () => sam];
    const page = watch(async () => answers.shift()!());
    await page.wait(2 * PAGE_PEOPLE_EVERY_MS);
    expect(page.shown).toEqual([sam, null, sam]);
    page.end();
  });

  it("stops once the server has no such read, as an older one, or no such page", async () => {
    const page = watch(() => Promise.reject(new ServerError("not-found", 404)));
    await page.wait(5 * PAGE_PEOPLE_EVERY_MS);
    expect(page.reads).toHaveBeenCalledTimes(1);
    expect(page.shown).toEqual([null]);
    page.end();
  });

  it("aborts a read on its way when it ends, shows nothing after, and never asks again", async () => {
    let answer = (_: PagePeople) => {};
    let asked: AbortSignal | undefined;
    const page = watch((signal) => {
      asked = signal;
      return new Promise((resolve) => (answer = resolve));
    });
    page.end();
    expect(asked!.aborted).toBe(true);
    answer(sam);
    await page.wait(5 * PAGE_PEOPLE_EVERY_MS);
    expect(page.shown).toEqual([]);
    expect(page.reads).toHaveBeenCalledTimes(1);
  });
});

it.each<[(string | null)[], number, string, string]>([
  [["Sam"], 0, "Sam has this open", "Sam has this open."],
  [[null], 0, "Someone has this open", "Someone has this open."],
  [["Sam", "Maya"], 0, "Sam and Maya have this open", "Sam and Maya have this open."],
  [["Sam", null], 0, "Sam and someone else have this open", "Sam and someone else have this open."],
  [[null, null], 0, "2 people have this open", "2 people have this open."],
  [["Sam", "Maya", "Lee"], 0, "3 people have this open", "Sam, Maya and Lee have this open."],
  [["Sam", null], 4, "6 people have this open", "Sam and 5 others have this open."],
])("says who has it open: %j and %i more", (names, more, short, full) => {
  expect(documentWords.othersHere(names, more)).toBe(short);
  expect(documentWords.allOthersHere(names, more)).toBe(full);
});
