// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { salesByPrint } from "../../../../examples/print-shop/sales-dashboard/sales.ts";
import { settleUp } from "../../../../examples/trip/trip-planner/settle.ts";
import page from "../../index.html?raw";
import { shortlistHtml } from "../shortlist.ts";
import { home } from "./content.ts";
import { catalogue } from "./stand.ts";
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
    page
      .replace("<!-- canvas-demo -->", shellHtml(home))
      .replace("<!-- shortlist-demo -->", shortlistHtml)
      .replace("<!-- catalogue-demo -->", catalogue(home.lists)),
    "text/html",
  );
  document.body.innerHTML = built.body.innerHTML;
  // The page's own script leaves this when it runs at phone width.
  get(".cx-plane").dataset.camera = "16 62 1";
  get("#demo").scrollIntoView = vi.fn();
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
  const shelf = card("shelf");
  const first = () => get<HTMLButtonElement>(shelf + ' [data-sell="0"]');
  first().focus();
  first().click();
  expect(first().disabled).toBe(true);
  expect(first().getAttribute("aria-label")).toContain("Sold out");
  expect(get("[data-sale-status]").textContent).toContain("Last Ferry sold for $28");
  expect(get(card("catalogue")).textContent).toContain("Sold out");
  expect(get(shelf).textContent).toContain("$28");
  expect(document.activeElement).toBe(get(shelf + " [data-undo-sale]"));
  click('[data-tab="shop"]');
  expect(get(card("stock") + " output").textContent).toBe("0");
  expect(get(card("sales")).textContent).toContain("Last Ferry");
  click('[data-tab="fair"]');
  click(shelf + " [data-undo-sale]");
  expect(first().disabled).toBe(false);
  expect(get("[data-sale-status]").textContent).toContain("Last Ferry sale cancelled");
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
  expect(get("[data-ask]").textContent).toBe("Ask");
});

it("keeps the agent reply local, shows the chosen cover in the shop and clears it on reset", () => {
  const cover = () => get<HTMLImageElement>(card("catalogue") + " img").alt;
  const review = ".cover-review";
  click('[data-tab="trip"]');
  click(review + ' [value="2"]');
  const note = get<HTMLInputElement>(review + " input[type=text]");
  note.value = "<b>Keep the type</b>";
  click(review + " [type=submit]");
  expect(get(".answer-note").textContent).toBe(note.value);
  expect(get(".answer-note").children).toHaveLength(0);
  click(".answer-receipt a");
  expect(get(".cx").dataset.open).toBe("fair");
  expect(cover()).toBe("Night Watch cover");
  expect(document.activeElement).toBe(get(card("catalogue") + " .cx-grip"));
  click('[data-do="reset"]');
  expect(cover()).toBe("Last Ferry cover");
  expect(note.value).toBe("");
  expect(get(".answer-receipt").hidden).toBe(true);
});

it("tells the agent the answer, fills the catalogue and takes both back", () => {
  vi.useFakeTimers();
  const said = () => [...get(".talk ol").children].map((line) => line.textContent);
  const cover = () => get<HTMLImageElement>(".result .lookbook img").alt;
  const before = said();
  expect(get(".result").hasAttribute("data-waiting")).toBe(true);

  click('.cover-review [value="2"]');
  expect(get(".result").hasAttribute("data-preview")).toBe(true);
  expect(get<HTMLImageElement>(".result .lookbook img").src).toContain("/night-print.webp");
  get<HTMLInputElement>(".cover-review input[type=text]").value = "<b>Bigger</b>";
  click(".cover-review [type=submit]");
  expect(get(".result").hasAttribute("data-waiting")).toBe(false);
  expect(get(".result").hasAttribute("data-preview")).toBe(false);
  expect(cover()).toBe("Night Watch cover");
  vi.runAllTimers();
  expect(said().slice(before.length)).toEqual([
    "Night Watch. <b>Bigger</b>",
    "I’ve put Night Watch on the cover.",
  ]);

  click(".answer-receipt button");
  expect(said()).toEqual(before);
  expect(get(".result").hasAttribute("data-waiting")).toBe(true);

  // Resetting the demo stops a reply that is still on its way.
  click('.cover-review [value="1"]');
  click(".cover-review [type=submit]");
  click('[data-do="reset"]');
  vi.runAllTimers();
  expect(said()).toEqual(before);
  expect(get(".result").hasAttribute("data-waiting")).toBe(true);
  expect(get(".result").hasAttribute("data-preview")).toBe(false);
});

it("can show the chosen cover after the visitor took the catalogue off the canvas", () => {
  click(card("catalogue") + " [data-more]");
  click(".cx-pop [data-remove]");
  click('.cover-review [value="1"]');
  click(".cover-review [type=submit]");
  click(".answer-receipt a");
  expect(get<HTMLImageElement>(".cx .lookbook img").alt).toBe("Lemon Season cover");
});

it("confirms either choice beside the same itinerary without editing the route", () => {
  const plan = get(".kyoto-day").textContent;
  const answer = get(".kyoto-decision output");
  const initial = answer.textContent;
  answer.scrollIntoView = vi.fn();
  for (const place of ["Kyoto Railway Museum", "Nishiki Market"]) {
    click(`.kyoto-vote input[value="${place}"]`);
    click(".kyoto-vote button");
    expect(answer.textContent).toContain(place);
    expect(get(".kyoto-day").textContent).toBe(plan);
    click(".kyoto-vote button");
    expect(answer.textContent).toBe(initial);
  }
});

it("says what each level of sharing allows", () => {
  const levels = get(".levels");
  const edit = levels.querySelectorAll("button")[2]!;
  edit.click();
  expect(edit.getAttribute("aria-pressed")).toBe("true");
  expect(levels.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
  expect(levels.querySelector('[role="status"]')!.textContent).toBe(edit.dataset.says);
  expect(get(".guest-view").dataset.level).toBe("Edit");
});
