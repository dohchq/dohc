// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { salesByPrint } from "../../../../examples/print-shop/sales-dashboard/sales.ts";
import { settleUp } from "../../../../examples/trip/trip-planner/settle.ts";
import page from "../../index.html?raw";
import { home } from "./content.ts";
import { standHtml } from "./stand.ts";
import { repaint } from "./store.ts";
import { shellHtml } from "./view.ts";

const get = <T extends Element = HTMLElement>(selector: string) => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
};
const click = (selector: string) => get(selector).click();
const { canvases, lists } = home;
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
    page
      .replace("<!-- canvas-demo -->", shellHtml(home))
      .replace("<!-- stand-shop -->", standHtml(stock, "shop"))
      .replace("<!-- stand-fair -->", standHtml(stock, "fair")),
    "text/html",
  );
  document.body.innerHTML = built.body.innerHTML;
  // The page's own script leaves this when it runs at phone width.
  get(".cx-plane").dataset.camera = "16 62 1";
  await import("../main.ts");
});

afterEach(() => vi.useRealTimers());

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

it("updates the guest list when the planner marks a deposit as paid", () => {
  const leo = guests.findIndex(([name]) => name === "Leo");
  expect(get(card("planner")).textContent).toContain("2 of 4");
  click(`${card("planner")} [data-cell="Guests/${leo}/3"]`);
  expect(get<HTMLInputElement>(`${card("guests")} [data-cell="Guests/${leo}/3"]`).checked).toBe(
    true,
  );
  expect(get(card("planner")).textContent).toContain("3 of 4");
});

it("leaves someone who can't come out of every calendar", () => {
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

it("changes the stock everywhere it shows when a print sells", () => {
  const left = Number(stock.rows[0]![2]);
  click('[data-tab="shop"]');
  click('[data-stand="fair"] [data-sell="0"]');
  expect(get('[data-stand="shop"] output').textContent).toBe(`${left - 1} left`);
  expect(get(`${card("stock")} output`).textContent).toBe(String(left - 1));
});

it("makes room on a phone for a wider view, even for a widget Undo brings back", () => {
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
  click(`${card("guests")} [data-more]`);
  click(".cx-pop [data-remove]");
  expect(document.querySelector(card("guests"))).toBeNull();
  expect(document.querySelector(card("arrivals"))).toBeTruthy();
  click(".cx-toast button");
  expect(get(card("guests")).textContent).toContain("Maya");
});

it("redraws an arrow when Undo brings its widget back after the other end moved", () => {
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
  const input = get<HTMLInputElement>(`${card("room")} input`);
  input.value = "<img src=x>";
  input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(get(`${card("room")} li:last-child`).textContent).toContain("<img src=x>");
  click('[data-do="new"]');
  click('[data-do="reset"]');
  expect(document.querySelectorAll(".cx [data-tab]")).toHaveLength(canvases.length);
  expect(get(card("room")).textContent).not.toContain("<img");
});

it("lets the agent change the guest list and the trip plan", () => {
  vi.useFakeTimers();
  const { ask } = canvases[0]!;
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
  vi.useFakeTimers();
  const { ask } = canvases[0]!;
  click("[data-ask]");
  click(`${card("plan")} [data-more]`);
  click(".cx-pop [data-remove]");
  vi.advanceTimersByTime(5000);
  expect(get(".cx-answer").textContent).toBe(ask!.answerWithoutNote);
  click(".cx-toast button");
  expect(get(card("plan")).textContent).not.toContain(ask!.line);
});

it("leaves Undo and someone typing alone when the agent finishes on a phone", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers();
  const { camera } = get(".cx-plane").dataset;
  click("[data-ask]");
  click(`${card("plan")} [data-more]`);
  click(".cx-pop [data-remove]");
  get(`${card("room")} input`).focus();
  vi.advanceTimersByTime(3200);
  expect(get(".cx-answer").textContent).toBe(canvases[0]!.ask!.answerWithoutNote);
  expect(get(".cx-plane").dataset.camera).toBe(camera);
  click(".cx-toast button");
  expect(get(card("plan"))).toBeTruthy();
});

it("stops the agent when the demo is reset", () => {
  vi.useFakeTimers();
  click("[data-ask]");
  vi.advanceTimersByTime(1500);
  expect(get(card("planner")).textContent).toContain("2 of 5");
  click('[data-do="reset"]');
  vi.runAllTimers();
  expect(get(card("planner")).textContent).toContain("2 of 4");
  expect(get(card("plan")).textContent).not.toContain(canvases[0]!.ask!.line);
  expect(get("[data-ask]").textContent).toBe("Ask");
});

it("says what each level of sharing allows", () => {
  const levels = get(".levels");
  const edit = levels.querySelectorAll("button")[2]!;
  edit.click();
  expect(edit.getAttribute("aria-pressed")).toBe("true");
  expect(levels.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
  expect(levels.querySelector('[role="status"]')!.textContent).toBe(edit.dataset.says);
});
