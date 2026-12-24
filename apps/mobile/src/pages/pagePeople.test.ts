// @vitest-environment jsdom
import { documentWords } from "@dohc/interface-words/documents";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { ServerError } from "../server/client";
import {
  PAGE_PEOPLE_EVERY_MS,
  usePagePeople,
  watchPagePeople,
  type PagePeople,
} from "./pagePeople";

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

it.each<[(string | null)[], number, string, string, string]>([
  [["Sam"], 0, "Sam has this open", "Sam has this open", "Sam has this open."],
  [[null], 0, "Someone has this open", "Someone has this open", "Someone has this open."],
  [
    ["Sam", "Maya"],
    0,
    "Sam and Maya",
    "Sam and Maya have this open",
    "Sam and Maya have this open.",
  ],
  [
    ["Sam", null],
    0,
    "Sam and someone else",
    "Sam and someone else have this open",
    "Sam and someone else have this open.",
  ],
  [[null, null], 0, "2 people", "2 people have this open", "2 people have this open."],
  [
    ["Sam", "Maya", "Lee"],
    0,
    "3 have this open",
    "3 people have this open",
    "Sam, Maya and Lee have this open.",
  ],
  [
    ["Sam", null],
    4,
    "6 have this open",
    "6 people have this open",
    "Sam and 5 others have this open.",
  ],
])("says who has it open: %j and %i more", (names, more, brief, short, full) => {
  expect(documentWords.othersHereBriefly(names, more)).toBe(brief);
  expect(documentWords.othersHere(names, more)).toBe(short);
  expect(documentWords.allOthersHere(names, more)).toBe(full);
});

describe("on a page", () => {
  it("shows nobody in the render that covers the page, or changes its workspace, and drops a late answer", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const answers: ((people: PagePeople) => void)[] = [];
    const send = vi.fn(() => new Promise<PagePeople>((resolve) => answers.push(resolve)));
    const signIn = { client: { send }, isCurrent: () => true } as unknown as SignIn;
    const home = { workspaceId: "home", isOpen: () => true };
    const other = { workspaceId: "other", isOpen: () => true };
    const drawn: (PagePeople | null)[] = [];
    function Page(props: { data: typeof home; objectId: string | null }) {
      drawn.push(usePagePeople(signIn, props.data, props.objectId));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const draw = (data: typeof home, objectId: string | null) =>
      act(async () => root.render(createElement(Page, { data, objectId })));
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    // Launch never reaches the canvas here, so reads start after its fallback.
    await draw(home, "page");
    expect(send).not.toHaveBeenCalled();
    await wait(800);
    await act(async () => answers.shift()!(sam));
    expect(drawn.at(-1)).toEqual(sam);

    drawn.length = 0;
    await draw(home, null);
    expect(drawn.every((people) => people === null)).toBe(true);
    await wait(5 * PAGE_PEOPLE_EVERY_MS);
    expect(send).toHaveBeenCalledTimes(1);

    await draw(home, "page");
    await wait(800);
    drawn.length = 0;
    await draw(other, "page");
    await act(async () => answers.shift()!(sam));
    expect(drawn.every((people) => people === null)).toBe(true);

    await wait(800);
    await act(async () => answers.shift()!({ names: [], more: 1 }));
    expect(drawn.at(-1)).toEqual({ names: [], more: 1 });
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
