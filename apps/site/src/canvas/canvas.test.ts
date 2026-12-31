// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { salesByPrint } from "../../../../examples/print-shop/sales-dashboard/sales.ts";
import { settleUp } from "../../../../examples/trip/trip-planner/settle.ts";
import page from "../../index.html?raw";
import { home } from "./content.ts";
import { repaint } from "./store.ts";
import { shellHtml } from "./view.ts";

const get = <T extends Element = HTMLElement>(selector: string) => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
};
const click = (selector: string) => get(selector).click();
const { canvases, lists } = home;
const trip = canvases.find((c) => c.id === "trip")!;
const guests = lists.Guests!.rows;
const stock = lists.Stock!;
const card = (id: string) => `.cx [data-widget="${id}"]`;

let resized: (() => void)[];

// The page as the build writes it, with the scripts that run on it.
beforeEach(async () => {
  resized = [];
  vi.resetModules();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
    },
  );
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1200);
  const built = new DOMParser().parseFromString(
    page.replace("<!-- canvas-demo -->", shellHtml(home)),
    "text/html",
  );
  document.body.innerHTML = built.body.innerHTML;
  // The page's own script leaves this when it runs at phone width.
  get(".cx-plane").dataset.camera = "16 62 1";
  get("#demo").scrollIntoView = vi.fn();
  await import("../main.ts");
});

afterEach(() => vi.useRealTimers());

it("keeps checked lines across tabs, previews the exact file with Ctrl+S and resets the list", () => {
  const dialog = get<HTMLDialogElement>(".take-file");
  dialog.showModal = vi.fn();
  const fetch = vi.fn();
  const share = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("navigator", { share, canShare: () => false });
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:list", revokeObjectURL });
  try {
    click(".demo-foot [data-start-list]");
    const input = get<HTMLTextAreaElement>(".cx-checklist textarea");
    expect(document.activeElement).toBe(input);
    input.value = "Keys\nKeys\n<img src=x>";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector(".cx-tasks img")).toBeNull();
    click('[data-line="1"]');
    click(`${card("checklist")} [data-more]`);
    click(".cx-pop [data-remove]");
    click(".demo-foot [data-start-list]");
    expect(get(".cx-checklist textarea")).toBe(input);
    expect(get<HTMLInputElement>('[data-line="1"]').checked).toBe(true);
    expect(document.querySelector(".cx-toast button")).toBeNull();
    click('[data-tab="fair"]');
    click(".demo-foot [data-start-list]");
    const shortcut = new KeyboardEvent("keydown", {
      key: "s",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(shortcut);
    expect(shortcut.defaultPrevented).toBe(true);
    expect(dialog.showModal).toHaveBeenCalledOnce();
    const preview = get<HTMLTextAreaElement>(".take-file textarea");
    const text = "- [ ] Keys\n- [x] Keys\n- [ ] <img src=x>\n";
    expect(preview.value).toBe(text);
    expect(get<HTMLAnchorElement>(".take-file a").download).toBe("My list.md");
    expect(get("[data-share]").textContent).toBe("Share text");
    expect(share).not.toHaveBeenCalled();
    click("[data-share]");
    expect(share).toHaveBeenCalledWith({ text });
    dialog.dispatchEvent(new Event("close"));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:list");
    expect(preview.value).toBe("");
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    click('[data-do="reset"]');
    expect(confirm).toHaveBeenCalledOnce();
    expect(get(".cx-checklist textarea")).toBe(input);
    click('[data-do="reset"]');
    click('[data-tab="mine"]');
    expect(get<HTMLTextAreaElement>(".cx-checklist textarea").value).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens private copies beside a draft and can restore each after Undo is gone", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("URL", { createObjectURL: () => "blob:list", revokeObjectURL: vi.fn() });
  const dialog = get<HTMLDialogElement>(".take-file");
  dialog.showModal = vi.fn();
  const picker = get<HTMLInputElement>('input[type="file"]');
  get("[data-open-status]").scrollIntoView = vi.fn();
  const pick = async (text: string, wait?: Promise<void>) => {
    const bytes = new TextEncoder().encode(text);
    const file = {
      name: "My list.md",
      size: bytes.length,
      arrayBuffer: async () => {
        await wait;
        return bytes.buffer;
      },
    };
    Object.defineProperty(picker, "files", { value: [file], configurable: true });
    picker.dispatchEvent(new Event("change"));
    await wait;
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const active = ".cx-plane:not([hidden])";
  const field = () => get<HTMLTextAreaElement>(`${active} .cx-checklist textarea`);
  try {
    expect(picker.closest("[data-demo]")).toBeTruthy();
    const choose = vi.spyOn(picker, "click").mockImplementation(() => {});
    click(".demo-foot [data-open-list]");
    click(".demo-foot [data-start-list]");
    const draft = field();
    draft.value = "Unfinished";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    click(`${active} [data-open-list]`);
    expect(choose).toHaveBeenCalledTimes(2);
    await pick("Just a note");
    expect(field()).toBe(draft);
    expect(get("[data-open-status]").textContent).toContain("- [ ]");
    const delayed = Promise.withResolvers<void>();
    const older = pick("- [ ] Older choice", delayed.promise);
    const text = "# Café\n- [x] Keys\n  - [ ] Keys\n- [ ] <img src=x>\n";
    await pick(text);
    delayed.resolve();
    await older;
    expect(document.querySelectorAll("[data-tab]")).toHaveLength(canvases.length + 1);
    expect(field().value).toBe(text);
    expect(get(`${active} .cx-progress`).textContent).toBe("1 of 3 done");
    expect(document.querySelector(".cx-tasks img")).toBeNull();
    click(`${active} [data-line="2"]`);
    const first = get('[data-tab][aria-current="true"]');
    expect(first.textContent).not.toBe("My list");
    click(`${active} [data-more]`);
    click(".cx-pop [data-remove]");
    await pick(text);
    expect(field().value).toBe(text);
    expect(get('[data-tab][aria-current="true"]').textContent).not.toBe(first.textContent);
    click(`${active} [data-more]`);
    click(".cx-pop [data-remove]");
    first.click();
    click(".cx-restore");
    const edited = text.replace("  - [ ]", "  - [x]");
    expect(field().value).toBe(edited);
    click(".cx-save");
    expect(get<HTMLTextAreaElement>(".take-file textarea").value).toBe(edited);
    expect(document.querySelector(".cx-toast button")).toBeTruthy();
    click(".cx-toast button");
    expect(field().value).toBe(text);
    click(`${active} [data-add-task]`);
    expect(field().value).toBe(text + "- [ ] ");
    expect(document.activeElement).toBe(field());
    click('[data-tab="mine"]');
    expect(field().value).toBe("Unfinished");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps a cancelled share and offers text on a new tap after Chrome refuses .md", async () => {
  const share = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
    .mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"))
    .mockResolvedValueOnce(undefined);
  vi.stubGlobal("navigator", { share, canShare: () => true });
  vi.stubGlobal("URL", { createObjectURL: () => "blob:list", revokeObjectURL: vi.fn() });
  get<HTMLDialogElement>(".take-file").showModal = vi.fn();
  const download = vi.spyOn(get<HTMLAnchorElement>(".take-file a"), "click");
  try {
    click("[data-save-note]");
    const button = get("[data-share]");
    button.click();
    await Promise.resolve();
    expect(share).toHaveBeenCalledWith({
      files: [expect.objectContaining({ name: "Launch notes.md" })],
    });
    expect(button.textContent).toBe("Share file");
    button.click();
    await Promise.resolve();
    expect(share).toHaveBeenCalledTimes(2);
    expect(download).not.toHaveBeenCalled();
    expect(button.textContent).toBe("Share text");
    expect(get(".take-file a").classList.contains("btn-primary")).toBe(true);
    button.click();
    expect(share).toHaveBeenLastCalledWith({
      text: get<HTMLTextAreaElement>(".take-file textarea").value,
    });
    get(".take-file").dispatchEvent(new Event("close"));
    click("[data-save-note]");
    expect(button.textContent).toBe("Share text");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("leaves the text selectable when the browser blocks downloads and the clipboard", async () => {
  const dialog = get<HTMLDialogElement>(".take-file");
  dialog.showModal = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject() } });
  vi.stubGlobal("URL", {});
  try {
    const launch = get<HTMLTextAreaElement>(".work-note textarea");
    launch.focus();
    launch.value = "Bring the frames";
    click("[data-save-note]");
    expect(get(".take-file a").hidden).toBe(true);
    expect(get("[data-share]").hidden).toBe(true);
    click("[data-copy]");
    await Promise.resolve();
    const preview = get<HTMLTextAreaElement>(".take-file textarea");
    expect(document.activeElement).toBe(preview);
    expect(preview.value.slice(preview.selectionStart, preview.selectionEnd)).toBe(launch.value);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("fits the canvas when the window changed size while the page loaded", () => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(720);
  for (const report of resized) report();
  expect(Number(get(".cx-plane").dataset.camera!.split(" ")[2])).toBeLessThan(1);
});

it("keeps what someone did before the canvas first reports its size", () => {
  click('[aria-label="Zoom in"]');
  click('[aria-label="Canvas style"]');
  const { camera } = get(".cx-plane").dataset;
  for (const report of resized) report();
  expect(get(".cx-plane").dataset.camera).toBe(camera);
  expect(get(".cx-pop").hidden).toBe(false);
});

it("opens a canvas as the mouse goes down, and lets a finger slide the tabs", () => {
  const press = (tab: string, pointerType: string) => {
    const event = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
    get(`[data-tab="${tab}"]`).dispatchEvent(Object.assign(event, { pointerType }));
  };
  const open = () => get('[data-tab][aria-current="true"]').dataset.tab;
  press("trip", "mouse");
  expect(open()).toBe("trip");
  press("fair", "touch");
  expect(open()).toBe("trip");
  click('[data-tab="fair"]');
  expect(open()).toBe("fair");
});

it("updates the guest list when the planner marks a deposit as paid", () => {
  click('[data-tab="trip"]');
  const leo = guests.findIndex(([name]) => name === "Leo");
  expect(get(card("planner")).textContent).toContain("2 of 4");
  click(`${card("planner")} [data-cell="Guests/${leo}/3"]`);
  expect(get<HTMLInputElement>(`${card("guests")} [data-cell="Guests/${leo}/3"]`).checked).toBe(
    true,
  );
  expect(get(card("planner")).textContent).toContain("3 of 4");
});

it("leaves someone who can't come out of every calendar", () => {
  click('[data-tab="trip"]');
  click(`${card("guests")} [data-more]`);
  click('.cx-pop [data-view="calendar"]');
  for (const id of ["guests", "arrivals"]) {
    expect(get(card(id)).textContent).toContain("Maya");
    expect(get(card(id)).textContent).not.toContain("Ben");
  }
});

it("splits a trip to the cent, even when two guests share a name", () => {
  const owed = (guests: string[], spent: { by: string; amount: number }[]) =>
    settleUp(guests, spent).payments.map(({ from, to, amount }) => `${from} ${to} ${amount}`);
  expect(owed(["Maya", "Jo", "Lee", "Lee"], [{ by: "Maya", amount: 90.4 }])).toEqual([
    "Lee Maya 45.2",
    "Jo Maya 22.6",
  ]);
  expect(owed(["Maya", "Jo", "Lee"], [{ by: "Maya", amount: 100 }])).toEqual([
    "Lee Maya 33.34",
    "Jo Maya 33.33",
  ]);
  expect(owed([], [{ by: "Maya", amount: 100 }])).toEqual([]);
});

it("counts what each order paid, and says how many have no total", () => {
  const sales = salesByPrint(
    [{ name: "Fig tree" }, { name: "Low tide" }],
    [
      { print: "Low tide", copies: 2, total: 55.5 },
      { print: "", copies: 1, total: 20 },
      { print: "Fig tree", copies: 5, total: null },
    ],
  );
  expect(sales).toEqual({
    total: 75.5,
    copies: 3,
    leftOut: 1,
    prints: [
      { name: "Fig tree", copies: 5 },
      { name: "Low tide", copies: 2 },
    ],
  });
});

it("keeps focus on the widget when a change removes its own button", () => {
  const body = document.createElement("div");
  body.className = "cx-card";
  body.innerHTML =
    '<button class="cx-grip"></button><div><button data-key="add">Add 5</button></div>';
  document.body.append(body);
  body.querySelector<HTMLElement>("[data-key]")!.focus();
  repaint(body.querySelector("div")!, "<p>Nothing to reprint.</p>");
  expect(document.activeElement).toBe(body.querySelector(".cx-grip"));
});

it("sells the last print, shares stock across canvases and reverses the sale", () => {
  click('[data-tab="fair"]');
  const shelf = card("shelf");
  const first = () => get<HTMLButtonElement>(shelf + ' [data-sell="0"]');
  first().focus();
  first().click();
  expect(first().disabled).toBe(true);
  expect(first().getAttribute("aria-label")).toContain("Sold out");
  expect(get("[data-status]").textContent).toContain("Last Ferry sold for $28");
  expect(get(card("catalogue")).textContent).toContain("Sold out");
  expect(get(shelf).textContent).toContain("$28");
  expect(document.activeElement).toBe(get(shelf + " [data-undo-sale]"));
  click('[data-tab="shop"]');
  expect(get(card("stock") + " output").textContent).toBe("0");
  expect(get(card("sales")).textContent).toContain("Last Ferry");
  click('[data-tab="fair"]');
  click(shelf + " [data-undo-sale]");
  expect(first().disabled).toBe(false);
  expect(get("[data-status]").textContent).toContain("Last Ferry sale cancelled");
  expect(get(card("catalogue")).textContent).not.toContain("Sold out");
  expect(get(card("sales")).textContent).toContain("Cancelled");
  expect(get(card("stock") + " output").textContent).toBe(String(stock.rows[0]![2]));
});

it("fits a newly added table on the phone canvas so a swipe reaches the last column", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  click('[data-do="new"]');
  click('[data-do="add"]');
  const item = [...document.querySelectorAll<HTMLButtonElement>(".cx-pop [data-add]")].find((el) =>
    el.textContent?.startsWith("Stock"),
  )!;
  const size = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(1297);
  item.click();
  size.mockRestore();
  const table = get('.cx-plane:not([hidden]) [data-kind="list"]');
  expect(table.style.getPropertyValue("--pw")).toBe("397");
});

it("makes room on a phone for a wider view, even for a widget Undo brings back", () => {
  click('[data-tab="trip"]');
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const content = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(1245);
  const at = (id: string, name: string) => Number(get(card(id)).style.getPropertyValue(name));
  const [width, next] = [at("guests", "--pw"), at("arrivals", "--px")];
  expect(next).toBeGreaterThan(at("guests", "--px"));
  click(`${card("arrivals")} [data-more]`);
  click(".cx-pop [data-remove]");
  click(`${card("guests")} [data-more]`);
  click('.cx-pop [data-view="calendar"]');
  click(".cx-toast button");
  content.mockRestore();
  expect(at("guests", "--pw")).toBe(width + 45);
  expect(at("arrivals", "--px")).toBe(next + 45);
});

it("puts a removed widget back with Undo", () => {
  click('[data-tab="trip"]');
  click(`${card("guests")} [data-more]`);
  click(".cx-pop [data-remove]");
  expect(document.querySelector(card("guests"))).toBeNull();
  expect(document.querySelector(card("arrivals"))).toBeTruthy();
  click(".cx-toast button");
  expect(get(card("guests")).textContent).toContain("Maya");
});

it("redraws an arrow when Undo brings its widget back after the other end moved", () => {
  click('[data-tab="trip"]');
  const grip = () => get(`${card("guests")} .cx-grip`);
  const arrow = () => get(".cx-plane:not([hidden]) path[data-from]").getAttribute("d");
  const before = arrow();
  click(`${card("planner")} [data-more]`);
  click(".cx-pop [data-remove]");
  grip().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  click(".cx-toast button");
  expect(arrow()).not.toBe(before);
  grip().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  expect(arrow()).toBe(before);
});

it("moves a guest and a widget with the arrow keys and keeps focus", () => {
  click('[data-tab="trip"]');
  const press = (key: string) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  click(`${card("guests")} [data-more]`);
  click('.cx-pop [data-view="board"]');
  const jo = guests.findIndex(([name]) => name === "Jo");
  get(`${card("guests")} [data-chip="Guests/${jo}/1"]`).focus();
  press("ArrowRight");
  expect(document.activeElement!.closest("section")!.dataset.column).toBe("Going");
  expect(get(card("planner")).textContent).toContain("2 of 5");

  const plan = get(card("plan"));
  const x = Number(plan.style.getPropertyValue("--x"));
  plan.querySelector<HTMLElement>(".cx-grip")!.focus();
  press("ArrowRight");
  expect(Number(plan.style.getPropertyValue("--x"))).toBeGreaterThan(x);
});

it("shows a Room message as text and clears everything on reset", () => {
  click('[data-tab="trip"]');
  const input = get<HTMLInputElement>(`${card("room")} input`);
  input.value = "<img src=x>";
  input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(get(`${card("room")} li:last-child`).textContent).toContain("<img src=x>");
  click('[data-do="new"]');
  click('[data-do="reset"]');
  click('[data-tab="trip"]');
  expect(document.querySelectorAll(".cx [data-tab]")).toHaveLength(canvases.length);
  expect(get(card("room")).textContent).not.toContain("<img");
});

it("lets the agent change the guest list and the trip plan", () => {
  click('[data-tab="trip"]');
  vi.useFakeTimers();
  const { ask } = trip;
  const going = () => get<HTMLSelectElement>(`${card("guests")} [data-cell="${ask!.cell}"]`).value;
  get("[data-ask]").focus();
  click("[data-ask]");
  click("[data-ask]");
  expect(going()).toBe("Invited");
  vi.runAllTimers();
  expect(going()).toBe("Going");
  expect(get(card("planner")).textContent).toContain("2 of 5");
  expect(get(card("plan")).textContent!.split(ask!.line)).toHaveLength(2);
  expect(document.activeElement!.textContent).toBe(ask!.answer);
});

it("doesn't say the agent changed a note that's gone", () => {
  click('[data-tab="trip"]');
  vi.useFakeTimers();
  const { ask } = trip;
  click("[data-ask]");
  click(`${card("plan")} [data-more]`);
  click(".cx-pop [data-remove]");
  vi.advanceTimersByTime(5000);
  expect(get(".cx-answer").textContent).toBe(ask!.answerWithoutNote);
  click(".cx-toast button");
  expect(get(card("plan")).textContent).not.toContain(ask!.line);
});

it("leaves Undo and someone typing alone when the agent finishes on a phone", () => {
  click('[data-tab="trip"]');
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers();
  const { camera } = get(".cx-plane").dataset;
  click("[data-ask]");
  click(`${card("plan")} [data-more]`);
  click(".cx-pop [data-remove]");
  get(`${card("room")} input`).focus();
  vi.advanceTimersByTime(3200);
  expect(get(".cx-answer").textContent).toBe(trip.ask!.answerWithoutNote);
  expect(get(".cx-plane").dataset.camera).toBe(camera);
  click(".cx-toast button");
  expect(get(card("plan"))).toBeTruthy();
});

it("stops the agent when the demo is reset", () => {
  click('[data-tab="trip"]');
  vi.useFakeTimers();
  click("[data-ask]");
  vi.advanceTimersByTime(1500);
  expect(get(card("planner")).textContent).toContain("2 of 5");
  click('[data-do="reset"]');
  click('[data-tab="trip"]');
  vi.runAllTimers();
  expect(get(card("planner")).textContent).toContain("2 of 4");
  expect(get(card("plan")).textContent).not.toContain(trip.ask!.line);
  expect(get("[data-ask]").textContent).toBe("Ask Claude Code");
});

const app = () => get(card("app")).textContent;
const task = (row: number) => lists["To do"]!.rows[row]![0] as string;
const taskStatus = (row: number) =>
  get<HTMLSelectElement>(`${card("todo")} [data-cell="To do/${row}/1"]`).value;

it("changes the app and the to-do list once you answer the coding agent", () => {
  vi.useFakeTimers();
  expect(app()).toContain("Not set");
  click(`${card("reminders")} [data-answer="reminders/1"]`);
  expect(app()).toContain("Not set");
  expect(document.querySelector(".cx-needs")).toBeNull();
  vi.advanceTimersByTime(1500);
  expect(app()).toContain("Every day at 6 pm");
  expect(get(card("reminders")).textContent).toContain("Reminders are set for 6 pm.");
  expect(task(3)).toBe("Set reminder time");
  expect(taskStatus(3)).toBe("Done");
});

it("takes you to the waiting question from another canvas", () => {
  click('[data-tab="shop"]');
  click(".cx-needs");
  expect(get(".cx").dataset.open).toBe("garden");
  expect(document.activeElement).toBe(get(`${card("reminders")} [data-answer]`));
});

it("points out the waiting question until you answer it or press somewhere else", () => {
  const pointedOut = () =>
    [...document.querySelectorAll<HTMLElement>("[data-spot]")].map((each) => each.dataset.widget);
  const prompt = get('[data-hint="garden"]');
  prompt.click();
  expect(pointedOut()).toEqual(["reminders"]);
  get(".cx-stage").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(pointedOut()).toEqual([]);
  prompt.click();
  get('[data-answer="reminders/0"]').click();
  expect(pointedOut()).toEqual([]);
});

it("asks again after a reset, without the earlier answer arriving late", () => {
  vi.useFakeTimers();
  click(`${card("reminders")} [data-answer="reminders/0"]`);
  click('[data-do="reset"]');
  vi.advanceTimersByTime(3000);
  expect(app()).toContain("Not set");
  expect(taskStatus(3)).toBe("To do");
  expect(get(".cx-needs").textContent).toBe("1");
  // The other agent starts over too, and its button works.
  vi.advanceTimersByTime(5000);
  click('[data-water="0"]');
  expect(app()).toContain("Watered today");
});
