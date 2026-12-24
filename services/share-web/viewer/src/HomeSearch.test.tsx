// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserSearch } from "@dohc/workspace-contracts/browser-search";
import { HomeSearch, useSearchShortcut } from "./HomeSearch";
import { jsonResponse, setControlValue } from "./testing";

const hit = { path: "trip/plan.md", title: "Plan", snippet: "Leave at nine." };
const ready = (extra: object = {}): BrowserSearch["result"] => ({
  status: "ready",
  results: [hit],
  indexBuilding: false,
  truncated: false,
  complete: true,
  ...extra,
});

let host: HTMLDivElement,
  root: Root,
  sent: Array<{ workspaceId: string; query: string }>,
  reply: () => Response | Promise<Response>;
const calls = { onOpen: vi.fn(), onClose: vi.fn(), onSignedOut: vi.fn(), onRefused: vi.fn() };
const found = (result: BrowserSearch["result"], userId = "ana") =>
  jsonResponse({ ok: true, userId, workspaceId: "home-1", result });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sent = [];
  reply = () => found(ready());
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return await reply();
    }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

const open = (opensFiles = true) =>
  act(async () =>
    root.render(
      <HomeSearch accountId="ana" workspaceId="home-1" opensFiles={opensFiles} {...calls} />,
    ),
  );
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const type = async (text: string, wait = 600) => {
  await act(async () => setControlValue(host.querySelector("input")!, text));
  await pass(wait);
};
const status = () => host.querySelector('[role="status"]')!.textContent;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((item) => item.textContent === name);

it("finds pages and opens one after closing, keeping a real address for a new tab", async () => {
  await open();
  await type("  plan ");
  expect(sent).toEqual([{ workspaceId: "home-1", query: "plan" }]);
  expect(status()).toBe("1 page");
  const link = host.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("/s/workspace/owner/home-1?file=trip%2Fplan.md");
  const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await act(async () => void link.dispatchEvent(modified));
  expect(calls.onOpen).not.toHaveBeenCalled();
  await act(async () => link.click());
  expect(calls.onOpen).toHaveBeenCalledWith("trip/plan.md");
  expect(calls.onClose.mock.invocationCallOrder[0]).toBeLessThan(
    calls.onOpen.mock.invocationCallOrder[0]!,
  );
});

it.each<[string, object, string, boolean]>([
  ["a finished search", { results: [] }, 'No pages match "plan".', false],
  [
    "an index still building",
    { results: [], indexBuilding: true, complete: false },
    "Indexing pages… Some results are not ready yet.",
    true,
  ],
  [
    "more matches than fit",
    { truncated: true, complete: false },
    "Showing the first matches. Add a word to narrow them.",
    false,
  ],
  [
    "a search cut short with nothing found",
    { results: [], truncated: true, complete: false },
    "Search could not finish all pages.",
    true,
  ],
  ["a search that missed pages", { complete: false }, "Search could not finish all pages.", true],
])("says what %s means", async (_name, extra, words, retries) => {
  reply = () => found(ready(extra));
  await open();
  await type("plan");
  expect(status()).toBe(words);
  expect(button("Try again") !== undefined).toBe(retries);
});

it("says when search is off for the home and when a query has nothing to look for", async () => {
  await open();
  reply = () => found({ status: "off" });
  await type("plan");
  expect(status()).toContain("Show on phone is off");
  reply = () => found({ status: "needs-text" });
  await type("???");
  expect(status()).toBe("Type at least one letter or number.");
});

it("retries a busy server once, then says it could not search and searches again when asked", async () => {
  reply = () => jsonResponse({ ok: false }, 503);
  await open();
  await type("plan");
  expect(status()).toBe("Searching…");
  await pass(2_000);
  expect(sent).toHaveLength(2);
  expect(status()).toBe("dohc could not search this workspace.");
  await pass(10_000);
  expect(sent).toHaveLength(2);
  reply = () => found(ready());
  await act(async () => button("Try again")!.click());
  await pass(600);
  expect(status()).toBe("1 page");
});

it("says the server is still preparing the home, keeps asking by itself, then shows what it found", async () => {
  reply = () => found({ status: "preparing" });
  await open();
  await type("plan");
  expect(status()).toContain("still getting this home ready to search");
  expect(button("Try again")).toBeUndefined();
  // A busy region may keep its announcements to itself.
  expect(host.querySelector('[role="status"]')!.closest('[aria-busy="true"]')).toBeNull();
  const said = host.querySelector('[role="status"]')!.firstChild;
  await pass(5 * 60_000);
  // One second apart here, where the server answers at once. It waits five of its own.
  expect(sent.length).toBeGreaterThan(100);
  expect(sent.length).toBeLessThanOrEqual(301);
  expect(host.querySelector('[role="status"]')!.firstChild).toBe(said);
  // One failure in between, as when the copy closes on a busy engine and opens again, changes nothing.
  reply = () => jsonResponse({ ok: false }, 503);
  await pass(1_000);
  expect(status()).toContain("still getting this home ready to search");
  reply = () => found({ status: "preparing" });
  await pass(2_000);
  // Another query waits for the same home, and never looks as if its search had begun.
  await act(async () => setControlValue(host.querySelector("input")!, "trip"));
  expect(status()).toContain("still getting this home ready to search");
  reply = () => found(ready());
  await pass(1_000);
  expect(status()).toBe("1 page");
  expect(sent.at(-1)).toEqual({ workspaceId: "home-1", query: "trip" });
  const count = sent.length;
  await pass(60_000);
  expect(sent).toHaveLength(count);
});

it("stops waiting for a home that is never ready, and starts over when asked", async () => {
  reply = () => found({ status: "preparing" });
  await open();
  await type("plan");
  await pass(10 * 60_000);
  // Typing something else does not start the wait again.
  await type("trip");
  await pass(5 * 60_000);
  expect(status()).toContain("has not finished getting this home ready");
  const count = sent.length;
  await pass(60_000);
  expect(sent).toHaveLength(count);
  await act(async () => button("Try again")!.click());
  await pass(600);
  expect(status()).toContain("still getting this home ready to search");
  reply = () => jsonResponse({ ok: false }, 503);
  await pass(10_000);
  expect(status()).toBe("dohc could not search this workspace.");
});

it("starts the wait again after the field was emptied, when nobody was asking", async () => {
  reply = () => found({ status: "preparing" });
  await open();
  await type("plan");
  await type("");
  await pass(16 * 60_000);
  await act(async () => setControlValue(host.querySelector("input")!, "trip"));
  expect(status()).toBe("Searching…");
  await pass(600);
  expect(status()).toContain("still getting this home ready to search");
});

it("stops asking once search closes", async () => {
  reply = () => found({ status: "preparing" });
  await open();
  await type("plan");
  const count = sent.length;
  await act(async () => root.render(null));
  await pass(60_000);
  expect(sent).toHaveLength(count);
});

it("sends at most two searches a second, drops the retry, and never shows an older query's answer", async () => {
  await open();
  await type("p", 260);
  await type("pl", 260);
  await type("pla", 200);
  // "p" went at 250 ms, so nothing else may go before 750 ms, and "pl" is out of date by then.
  expect(sent.map(({ query }) => query)).toEqual(["p"]);
  let late!: (response: Response) => void;
  reply = () => new Promise<Response>((resolve) => (late = resolve));
  await pass(400);
  expect(sent.map(({ query }) => query)).toEqual(["p", "pla"]);
  reply = () => found(ready({ results: [] }));
  await type("plan", 600);
  late(found(ready()));
  await pass(0);
  expect(status()).toBe('No pages match "plan".');
  expect(host.querySelector("a")).toBeNull();
  const count = sent.length;
  await type("", 5_000);
  expect(sent).toHaveLength(count);
  expect(status()).toBe("");
});

it("shows nothing found for another account, and tells the page who to ask about", async () => {
  await open();
  await type("plan");
  expect(host.querySelector("a")).not.toBeNull();
  reply = () => found(ready(), "sam");
  await type("plans");
  expect(host.querySelector("a")).toBeNull();
  expect(calls.onRefused).toHaveBeenCalledTimes(1);
  reply = () => jsonResponse({ ok: false }, 404);
  await type("plan");
  expect(calls.onRefused).toHaveBeenCalledTimes(2);
  reply = () => jsonResponse({ ok: false }, 401);
  await type("plans");
  expect(calls.onSignedOut).toHaveBeenCalledTimes(1);
  expect(status()).toBe("dohc could not search this workspace.");
});

it("names the pages without links where the home is too large to open", async () => {
  await open(false);
  await type("plan");
  expect(host.querySelector("a")).toBeNull();
  expect(host.textContent).toContain("trip/plan.md");
  expect(host.textContent).toContain("Open these pages in the dohc app.");
});

it("moves between the field and the results with the arrow keys", async () => {
  reply = () => found(ready({ results: [hit, { ...hit, path: "trip/b.md" }] }));
  await open();
  await type("plan");
  const input = host.querySelector("input")!,
    [first, second] = host.querySelectorAll("a");
  input.focus();
  const press = (key: string) =>
    act(
      async () =>
        void document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        ),
    );
  await press("ArrowDown");
  expect(document.activeElement).toBe(first);
  await press("ArrowDown");
  await press("ArrowDown");
  expect(document.activeElement).toBe(second);
  await press("ArrowUp");
  await press("ArrowUp");
  expect(document.activeElement).toBe(input);
});

it("leaves the arrow keys to an input method that is composing", async () => {
  await open();
  await type("plan");
  const input = host.querySelector("input")!;
  input.focus();
  const down = new KeyboardEvent("keydown", {
    key: "ArrowDown",
    isComposing: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => void input.dispatchEvent(down));
  expect(down.defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(input);
});

it("closes on a press outside, not on a drag that ends there", async () => {
  await open();
  const dialog = host.querySelector("dialog")!;
  const send = (target: Element, kind: string) =>
    act(async () => void target.dispatchEvent(new MouseEvent(kind, { bubbles: true })));
  await send(host.querySelector("input")!, "mousedown");
  await send(dialog, "click");
  expect(calls.onClose).not.toHaveBeenCalled();
  await send(dialog, "mousedown");
  await send(dialog, "click");
  expect(calls.onClose).toHaveBeenCalledTimes(1);
});

it("never says a new query found nothing before searching for it", async () => {
  reply = () => found(ready({ results: [] }));
  await open();
  const live = host.querySelector('[role="status"]')!;
  // The live region is there, unhidden, before it has anything to say.
  expect(live.closest("[hidden]")).toBeNull();
  await type("zzzz");
  expect(status()).toBe('No pages match "zzzz".');
  const said: Array<string | null> = [];
  const watch = new MutationObserver((records) =>
    said.push(...records.map(({ oldValue }) => oldValue)),
  );
  watch.observe(live, { characterData: true, characterDataOldValue: true, subtree: true });
  await type("lisbon", 0);
  watch.disconnect();
  expect(said).toEqual(['No pages match "zzzz".']);
  expect(status()).toBe("Searching…");
});

it("opens with the shortcut only while enabled and no dialog is open", async () => {
  const shown = vi.fn();
  function Page({ enabled }: { enabled: boolean }) {
    useSearchShortcut(enabled, shown);
    return <dialog />;
  }
  const press = () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }),
    );
  await act(async () => root.render(<Page enabled={false} />));
  press();
  expect(shown).not.toHaveBeenCalled();
  await act(async () => root.render(<Page enabled />));
  host.querySelector("dialog")!.open = true;
  press();
  expect(shown).not.toHaveBeenCalled();
  host.querySelector("dialog")!.open = false;
  press();
  expect(shown).toHaveBeenCalledTimes(1);
});
