// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startCanvas } from "./canvas.ts";
import { labs } from "./lab.ts";
import { shellHtml } from "./view.ts";

const get = <T extends HTMLElement = HTMLElement>(selector: string) => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
};
const card = (id: string) => `[data-widget="${id}"]`;
function open(slug: string) {
  const { seed } = labs.find((lab) => lab.slug === slug)!;
  document.body.innerHTML = shellHtml(seed);
  startCanvas(get(".cx"), seed);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const observer = class {
    observe() {}
  };
  vi.stubGlobal("ResizeObserver", observer);
  vi.stubGlobal("IntersectionObserver", observer);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("fixes the cactus in the app and on the board once you send the message", () => {
  open("bug-list");
  const column = (name: string) => get(`${card("bugs")} [data-column="${name}"]`).textContent;
  expect(column("To do")).toContain("Cactus");
  expect(get("[data-turned]").dataset.turned).toBe("down");
  const room = () => get(card("room")).textContent;
  expect(document.querySelector("[data-room]")).toBeNull();
  get(`${card("room")} [data-answer]`).click();
  expect(column("Working")).toContain("Cactus");
  expect(room()).toContain("Working…");
  get<HTMLInputElement>("[data-room] input").value = "Thanks";
  vi.advanceTimersByTime(1500);
  expect(room()).toContain("Fixed. The cactus is upright again.");
  expect(room()).not.toContain("Working…");
  expect(get<HTMLInputElement>("[data-room] input").value).toBe("Thanks");
  expect(column("Fixed")).toContain("Cactus");
  expect(get("[data-turned]").dataset.turned).toBe("up");
  get('[data-do="reset"]').click();
  expect(column("To do")).toContain("Cactus");
  expect(get("[data-turned]").dataset.turned).toBe("down");
});

it("keeps the design you pick and fades the other", () => {
  open("before-and-after");
  expect(get(".cx-needs").textContent).toBe("1");
  get('[data-answer="redesign/1"]').click();
  vi.advanceTimersByTime(1500);
  expect(get(card("before")).hasAttribute("data-dropped")).toBe(true);
  expect(get(card("after")).hasAttribute("data-dropped")).toBe(false);
  expect(document.querySelector(".cx-needs")).toBeNull();
  const said = [...document.querySelectorAll(`${card("room")} li`)].map((li) => li.textContent);
  expect(said.at(-2)).toContain("After");
  expect(said.at(-1)).toContain("I’ll keep the new shelf.");
});

it("shows your edits and version on the release page", () => {
  open("release-notes");
  const note = get(`${card("notes")} .cx-note`);
  // jsdom has no innerText.
  Object.defineProperty(note, "innerText", { value: "What’s new\n\n<b>Faster</b> to open\n" });
  note.dispatchEvent(new Event("input", { bubbles: true }));
  const page = () => get(`${card("page")} .garden`);
  expect([...page().querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "<b>Faster</b> to open",
  ]);
  get('[data-answer="draft/1"]').click();
  vi.advanceTimersByTime(1500);
  expect(get(card("room")).textContent).toContain("I’ve updated the release page to 2.0.");
  expect(page().querySelector("h3")!.textContent).toBe("Pocket Garden 2.0");
  expect(page().querySelectorAll("li")).toHaveLength(1);
});

it("keeps your place in the Room while the agent works", () => {
  open("before-and-after");
  const messages = get(`${card("room")} ul`);
  const choice = get('[data-answer="redesign/1"]');
  choice.focus();
  choice.click();
  expect(document.activeElement).toBe(messages);
  const input = get<HTMLInputElement>("[data-room] input");
  input.value = "Nice work";
  get("[data-room]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(messages.lastElementChild!.textContent).toContain("Working…");
  input.focus();
  input.value = "One more thing";
  input.setSelectionRange(0, 3);
  vi.advanceTimersByTime(1500);
  expect(messages.lastElementChild!.textContent).toContain("I’ll keep the new shelf.");
  expect(document.activeElement).toBe(input);
  expect([input.value, input.selectionEnd]).toEqual(["One more thing", 3]);
});

it("leaves the Room alone when you change something else", () => {
  open("before-and-after");
  const question = get('[data-answer="redesign/0"]');
  get("[data-water]").click();
  expect(get("[data-water]").getAttribute("aria-pressed")).toBe("true");
  expect(question.isConnected).toBe(true);
});

it("brings back a removed Room when you go to its question", () => {
  open("before-and-after");
  get(`${card("room")} [data-more]`).click();
  get("[data-remove]").click();
  expect(document.querySelector('[data-kind="room"]')).toBeNull();
  get(".cx-needs").click();
  expect((document.activeElement as HTMLElement).dataset.answer).toBe("redesign/0");
});
