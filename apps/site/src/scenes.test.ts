// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import page from "../index.html?raw";
import { startDesk, startFriend, startGarage } from "./scenes.ts";

const built = new DOMParser().parseFromString(page, "text/html");
let section: HTMLElement;
let arrive: () => void;
const get = <T extends Element = HTMLElement>(selector: string) =>
  section.querySelector<T>(selector)!;
const text = (selector: string) => get(selector).textContent;
const click = (selector: string) => get(selector).click();

function start(
  selector: string,
  run: (root: HTMLElement) => void,
  { motion = true }: { motion?: boolean } = {},
) {
  vi.stubGlobal("matchMedia", () => ({ matches: motion }));
  section = document.importNode(built.querySelector<HTMLElement>(selector)!, true);
  document.body.replaceChildren(section);
  run(section);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        arrive = () => callback([{ isIntersecting: true }]);
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("types the request, runs the engine and hands over a working calculator", () => {
  start(".under", startGarage);
  const request = built.querySelector(".wish span")!.textContent;
  expect(text(".wish span")).toBe("");
  arrive();
  vi.advanceTimersByTime(2300);
  expect(text(".wish span")).toBe(request);
  expect(section.dataset.ran).toBeUndefined();
  vi.advanceTimersByTime(400);
  expect(section.dataset.ran).toBe("");
  expect(section.dataset.step).toBe("running");
  vi.runAllTimers();
  expect(section.dataset.step).toBe("made");
});

it("skips to the engine when you press it before the request is typed", () => {
  start(".under", startGarage);
  arrive();
  vi.advanceTimersByTime(800);
  click(".engine-art button");
  expect(text(".wish span")).toBe(built.querySelector(".wish span")!.textContent);
  vi.advanceTimersByTime(2900);
  expect(section.dataset.step).toBe("made");
  expect(vi.getTimerCount()).toBe(0);
});

it("adds up the prints and takes 10% off from the third", () => {
  start(".under", startGarage, { motion: false });
  const total = () => [text("[data-count]"), text(".calc-total b"), text(".calc-off")];
  expect(section.dataset.step).toBeUndefined();
  expect(total()).toEqual(["3 prints", "$75.60", "10% off for 3 or more prints"]);
  click('[aria-label="Fewer prints"]');
  expect(total()).toEqual(["2 prints", "$56.00", ""]);
  click('[aria-label="Fewer prints"]');
  expect(total()).toEqual(["1 print", "$28.00", ""]);
  expect(get<HTMLButtonElement>('[aria-label="Fewer prints"]').disabled).toBe(true);
  for (let i = 1; i < 12; i++) click('[aria-label="More prints"]');
  expect(total()[1]).toBe("$302.40");
  expect(get<HTMLButtonElement>('[aria-label="More prints"]').disabled).toBe(true);
});

it("turns off the Wi-Fi, then still saves the change you see typed", () => {
  start(".folder", startDesk);
  const note = get<HTMLTextAreaElement>("textarea");
  expect(text(".router")).toBe("Wi-Fi is on");
  expect(note.value).toContain("Doors open at 10\n");
  expect(section.dataset.before).toBe("");
  arrive();
  vi.advanceTimersByTime(1600);
  expect(text(".router")).toBe("Wi-Fi is off");
  expect(note.value).toContain("Doors open at 10\n");
  vi.runAllTimers();
  expect(note.value).toBe(built.querySelector("textarea")!.value);
  expect(section.dataset.before).toBeUndefined();
  expect(get("[data-saved]").dataset.saved).toBe("now");
  expect(section.dataset.typing).toBeUndefined();
});

it("saves the time on screen when tapped before the scripted edit", () => {
  start(".folder", startDesk);
  arrive();
  const note = get<HTMLTextAreaElement>("textarea");
  const visible = note.value;
  expect(visible).toContain("Doors open at 10\n");
  let exported = "";
  get("[data-save-note]").addEventListener("click", () => (exported = note.value));
  click("[data-save-note]");
  expect(exported).toBe(visible);
  vi.runAllTimers();
  expect(note.value).toBe(visible);
});

it("never types over what you wrote", () => {
  start(".folder", startDesk);
  const note = get<HTMLTextAreaElement>("textarea");
  note.focus();
  expect(text(".router")).toBe("Wi-Fi is off");
  note.value = "Mine";
  note.dispatchEvent(new Event("input"));
  note.blur();
  click(".router");
  arrive();
  vi.runAllTimers();
  expect(note.value).toBe("Mine");
  expect(text(".router")).toBe("Wi-Fi is on");
});

it("finishes the change when you click into the note halfway", () => {
  start(".folder", startDesk);
  arrive();
  vi.advanceTimersByTime(3300);
  const note = get<HTMLTextAreaElement>("textarea");
  expect(note.value).toContain("Doors open at 1\n");
  note.focus();
  expect(note.value).toContain("Doors open at 9\n");
  expect(section.dataset.typing).toBeUndefined();
  note.value = "Mine";
  vi.runAllTimers();
  expect(note.value).toBe("Mine");
});

it("lets Maya look, then comment, then edit", () => {
  start(".afternoon", startFriend);
  const title = () => text("[data-title]");
  const pressed = () => text('.steps [aria-pressed="true"]');
  expect(pressed()).toBe("Can view");
  expect(title()).toBe("New prints out Friday");
  arrive();
  vi.advanceTimersByTime(3900);
  expect(pressed()).toBe("Can comment");
  expect(title()).toBe("New prints out Friday");
  vi.runAllTimers();
  expect(pressed()).toBe("Can edit");
  expect(title()).toBe("Night Watch and friends, out Friday");
  expect(section.dataset.done).toBe("");
});

it("drops Maya's edit when you pick another level halfway", () => {
  start(".afternoon", startFriend);
  click('[data-level-step="edit"]');
  vi.advanceTimersByTime(1500);
  expect(section.dataset.writing).toBe("");
  click('[data-level-step="view"]');
  arrive = () => {};
  vi.runAllTimers();
  expect(section.dataset.level).toBe("view");
  expect(section.dataset.writing).toBeUndefined();
  expect(text("[data-title]")).toBe("New prints out Friday");
});

it("shows each scene finished for someone who prefers less motion", () => {
  start(".folder", startDesk, { motion: false });
  expect(text(".router")).toBe("Wi-Fi is off");
  expect(get<HTMLTextAreaElement>("textarea").value).toContain("Doors open at 9\n");
  click(".router");
  expect(text(".router")).toBe("Wi-Fi is on");

  start(".afternoon", startFriend, { motion: false });
  expect(section.dataset.level).toBe("edit");
  click('[data-level-step="comment"]');
  expect(text("[data-title]")).toBe("New prints out Friday");
  click('[data-level-step="edit"]');
  expect(text("[data-title]")).toBe("Night Watch and friends, out Friday");
  expect(vi.getTimerCount()).toBe(0);
});
