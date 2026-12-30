// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import page from "../drive.html?raw";
import { fillPartials } from "../partials.ts";
import { startComputers } from "./computers.ts";
import { startFriend } from "./friend.ts";
import { startRoad } from "./road.ts";
import { startShop } from "./shop.ts";

const built = new DOMParser().parseFromString(fillPartials(page), "text/html");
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

it("types on the laptop, then shows the finished line on the desktop", () => {
  start(".computers", startComputers);
  const laptop = get<HTMLTextAreaElement>(".laptop textarea");
  const desktop = get<HTMLTextAreaElement>(".desktop textarea");
  const finished = built.querySelector<HTMLTextAreaElement>(".laptop textarea")!.value;
  expect(laptop.value).toBe(desktop.value);
  expect(finished.startsWith(laptop.value)).toBe(true);
  expect(laptop.value).not.toBe(finished);
  arrive();
  for (let i = 0; i < 200 && laptop.value !== finished; i++) vi.advanceTimersByTime(50);
  expect(laptop.value).toBe(finished);
  expect(desktop.value).not.toBe(finished);
  vi.runAllTimers();
  expect(desktop.value).toBe(finished);
  expect(section.dataset.typing).toBeUndefined();
});

it("sends what you type on either computer to the other", () => {
  start(".computers", startComputers);
  const laptop = get<HTMLTextAreaElement>(".laptop textarea");
  const desktop = get<HTMLTextAreaElement>(".desktop textarea");
  arrive();
  vi.advanceTimersByTime(1500);
  desktop.focus();
  expect(laptop.value).toContain("Bring price cards");
  desktop.value = "From the desktop";
  desktop.dispatchEvent(new Event("input"));
  vi.runAllTimers();
  expect(laptop.value).toBe("From the desktop");
  laptop.focus();
  laptop.value = "And back";
  laptop.dispatchEvent(new Event("input"));
  vi.runAllTimers();
  expect(desktop.value).toBe("And back");
  laptop.value = "And back again";
  laptop.dispatchEvent(new Event("input"));
  desktop.focus();
  expect(desktop.value).toBe("And back again");
  desktop.value = "Away for a moment";
  desktop.dispatchEvent(new Event("input"));
  desktop.dispatchEvent(new Event("focus"));
  expect([desktop.value, laptop.value]).toEqual(["Away for a moment", "Away for a moment"]);
});

it("leaves a note alone when you were in it before the page's script arrived", () => {
  start(".computers", (root) => {
    root.querySelector<HTMLTextAreaElement>(".laptop textarea")!.focus();
    startComputers(root);
  });
  const laptop = get<HTMLTextAreaElement>(".laptop textarea");
  const desktop = get<HTMLTextAreaElement>(".desktop textarea");
  laptop.value = "My own note";
  laptop.dispatchEvent(new Event("input"));
  vi.runAllTimers();
  desktop.focus();
  expect([laptop.value, desktop.value]).toEqual(["My own note", "My own note"]);
});

it("shares an edit made before the page's script arrived, and the one you're in wins", () => {
  const early = (edits: Record<string, string>, focus?: string) => {
    start(".computers", (root) => {
      const note = (where: string) =>
        root.querySelector<HTMLTextAreaElement>(`.${where} textarea`)!;
      for (const [where, value] of Object.entries(edits)) note(where).value = value;
      if (focus) note(focus).focus();
      startComputers(root);
    });
    return ["laptop", "desktop"].map(
      (where) => get<HTMLTextAreaElement>(`.${where} textarea`).value,
    );
  };
  expect(early({ desktop: "Mine" })).toEqual(["Mine", "Mine"]);
  expect(early({ laptop: "Older", desktop: "Newer" }, "desktop")).toEqual(["Newer", "Newer"]);
  expect(early({ laptop: "One", desktop: "Two" })).toEqual(["One", "Two"]);
});

it("brakes to a stop and drives on without rolling back", () => {
  const road = { animationName: "past", playbackRate: 1 };
  const rates: number[] = [];
  const press = () => {
    click(".car");
    for (let i = 0; i < 60; i++) {
      vi.advanceTimersByTime(16);
      rates.push(road.playbackRate);
    }
  };
  start(".opening", (root) => {
    root.getAnimations = () => [road as unknown as Animation];
    startRoad(root);
  });
  // A frame's time can be a little earlier than the click that asked for it.
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + 30);
  press();
  expect(road.playbackRate).toBe(0);
  expect(get(".car").getAttribute("aria-label")).toBe("Start the car");
  press();
  expect(road.playbackRate).toBe(1);
  expect(get(".car").getAttribute("aria-label")).toBe("Stop the car");
  expect(Math.min(...rates)).toBe(0);
  expect(Math.max(...rates)).toBe(1);
  vi.restoreAllMocks();
});

const names = () =>
  [...section.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent);
const lefts = () => [...section.querySelectorAll("[data-left]")].map((each) => each.textContent);
function reserve(name: string) {
  get<HTMLInputElement>("input").value = name;
  click(".phone button");
  vi.runAllTimers();
}

it("adds a reservation from the phone to the list on the canvas until the print sells out", () => {
  start(".evening", startShop);
  expect(names()).toEqual(["Ana", "Theo"]);
  expect(lefts()).toEqual(["4 left", "4 left"]);
  arrive();
  vi.runAllTimers();
  expect(names()).toEqual(["Ana", "Theo", "Priya"]);
  expect(lefts()).toEqual(["3 left", "3 left"]);
  expect(get(".phone-done").ariaHidden).toBeNull();
  // The second one doesn't wait for the first to land.
  get<HTMLInputElement>("input").value = " Sam ";
  click(".phone button");
  reserve("");
  expect(names().slice(3)).toEqual(["Sam", "You"]);
  reserve("Lee");
  expect(lefts()).toEqual(["Sold out", "Sold out"]);
  expect(get<HTMLButtonElement>(".phone button").disabled).toBe(true);
});

it("leaves the name to you when you click into it halfway", () => {
  start(".evening", startShop);
  arrive();
  vi.advanceTimersByTime(1000);
  const name = get<HTMLInputElement>("input");
  expect(name.value).not.toBe("");
  name.focus();
  expect(name.value).toBe("");
  name.value = "Mine";
  vi.runAllTimers();
  expect(name.value).toBe("Mine");
  expect(names()).toEqual(["Ana", "Theo", "Priya"]);
});

it("takes your reservation instead of playing its own", () => {
  start(".evening", startShop);
  arrive();
  vi.advanceTimersByTime(1000);
  click(".phone button");
  expect(names()).toEqual(["Ana", "Theo", "Priya"]);
  vi.runAllTimers();
  expect(names()).toEqual(["Ana", "Theo", "Priya"]);

  start(".evening", startShop);
  const name = get<HTMLInputElement>("input");
  name.focus();
  name.value = "Alice";
  name.blur();
  arrive();
  vi.runAllTimers();
  expect(name.value).toBe("Alice");
  expect(names()).toEqual(["Ana", "Theo"]);
  for (const who of ["Alice", "Bo", "Cy"]) reserve(who);
  name.focus();
  reserve("Di");
  expect(document.activeElement).toBe(get(".phone-done"));
});

it("tells screen readers about your reservation, not the one that plays", () => {
  start(".evening", startShop);
  const done = get(".phone-done");
  arrive();
  for (let i = 0; i < 100 && !done.textContent; i++) vi.advanceTimersByTime(50);
  expect(done.textContent).toBe("Your print is reserved");
  expect(done.ariaHidden).toBe("true");
  // The line is back, and empty, before yours fills it.
  get("input").focus();
  expect([done.ariaHidden, done.textContent]).toEqual([null, ""]);
  click(".phone button");
  expect([done.ariaHidden, done.textContent]).toEqual([null, "Your print is reserved"]);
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
  arrive();
  vi.runAllTimers();
  expect(section.dataset.level).toBe("view");
  expect(section.dataset.writing).toBeUndefined();
  expect(text("[data-title]")).toBe("New prints out Friday");
});

it("shows each scene finished for someone who prefers less motion", () => {
  start(".computers", startComputers, { motion: false });
  expect(get<HTMLTextAreaElement>(".desktop textarea").value).toContain("Bring price cards");
  start(".evening", startShop, { motion: false });
  expect(names()).toEqual(["Ana", "Theo", "Priya"]);
  reserve("Sam");
  expect(names()).toContain("Sam");

  start(".afternoon", startFriend, { motion: false });
  expect(section.dataset.level).toBe("edit");
  click('[data-level-step="comment"]');
  expect(text("[data-title]")).toBe("New prints out Friday");
  click('[data-level-step="edit"]');
  expect(text("[data-title]")).toBe("Night Watch and friends, out Friday");
  expect(vi.getTimerCount()).toBe(0);
});
