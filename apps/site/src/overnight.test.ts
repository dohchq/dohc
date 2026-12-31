// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import page from "../index.html?raw";
import { startOvernight } from "./overnight.ts";

let section: HTMLElement;
let arrive: () => void;
const get = (selector: string) => section.querySelector<HTMLElement>(selector)!;
const text = (selector: string) => get(selector).textContent;
const click = (selector: string) => get(selector).click();
const phase = () => section.dataset.phase;
const waiting = () => section.querySelectorAll("[data-waiting]").length;
const pressed = () => get('.steps [aria-pressed="true"]').textContent;

function start({ motion = true } = {}) {
  vi.stubGlobal("matchMedia", () => ({ matches: motion }));
  startOvernight(section);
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
  const built = new DOMParser().parseFromString(page, "text/html");
  section = document.importNode(built.querySelector<HTMLElement>(".overnight")!, true);
  document.body.replaceChildren(section);
});

afterEach(() => vi.useRealTimers());

it("holds the finished morning before the script runs, with nothing to press", () => {
  expect(phase()).toBe("morning");
  expect(waiting()).toBe(0);
  expect(section.querySelectorAll("fieldset:disabled")).toHaveLength(2);
  expect(section.querySelectorAll(".card-list [data-done]")).toHaveLength(4);
});

it("types the request, brings in the work overnight and stops at your choices", () => {
  start();
  expect(phase()).toBe("evening");
  expect(waiting()).toBe(4);
  arrive();
  vi.advanceTimersByTime(3500);
  expect(text(".room-type span")).toBe(text(".room-ask"));

  vi.advanceTimersByTime(2000);
  expect(phase()).toBe("night");
  expect(get(".card-page").hasAttribute("data-waiting")).toBe(false);
  expect(waiting()).toBe(3);

  vi.runAllTimers();
  expect(phase()).toBe("morning");
  expect(pressed()).toBe("You decide");
  expect(text("time")).toBe("Thu 8:05 am");
  expect(waiting()).toBe(0);
  expect(section.querySelectorAll(".card-list [data-done]")).toHaveLength(4);
  expect(section.querySelectorAll('.room-choices [aria-pressed="true"]')).toHaveLength(0);
});

it("puts both answers into the page, the post and the email", () => {
  start({ motion: false });
  click('[data-cover="lemons"]');
  click('[data-cover="night"]');
  expect(section.dataset.cover).toBe("night");
  expect(text(".card-post p")).toBe("Night Watch is on the cover. New prints out Friday.");
  expect(section.hasAttribute("data-decided")).toBe(false);
  expect(text('.room-choices [role="status"]')).toBe("");

  click('button[data-when="Friday evening"]');
  expect(text(".card-page strong")).toBe("New prints out Friday evening");
  expect(text(".card-post p")).toContain("New prints out Friday evening.");
  expect(text(".card-mail strong")).toBe("A first look at Night Watch");
  expect(text(".card-mail p")).toBe("New prints go on sale Friday evening.");
  expect(text('button[data-when="Friday morning"]')).toBe("Friday morning");
  expect(section.querySelectorAll(".card-list [data-done]")).toHaveLength(5);
  expect(text('.room-choices [role="status"]')).toBe(
    "Your page, post and email are ready to review.",
  );
});

it("drops the run in progress and your answers when you pick another step", () => {
  start();
  click('[data-step="night"]');
  vi.advanceTimersByTime(3000);
  click('[data-step="morning"]');
  click('[data-cover="lemons"]');
  click('button[data-when="Friday morning"]');
  vi.runAllTimers();
  expect(phase()).toBe("morning");
  expect(section.dataset.cover).toBe("lemons");

  click('[data-step="evening"]');
  expect(section.hasAttribute("data-decided")).toBe(false);
  expect(text(".card-page strong")).toBe("New prints out Friday");
  arrive();
  vi.runAllTimers();
  expect(phase()).toBe("morning");
  expect(section.hasAttribute("data-cover")).toBe(false);
});

it("shows each step at once, without playing, for someone who prefers less motion", () => {
  start({ motion: false });
  expect(phase()).toBe("morning");
  click('[data-step="evening"]');
  expect(text(".room-type span")).toBe(text(".room-ask"));
  click('[data-step="night"]');
  expect(waiting()).toBe(0);
  expect(text("time")).toBe("Thu 12:00 am");
  expect(section.querySelectorAll(".card-list [data-done]")).toHaveLength(4);
  vi.runAllTimers();
  expect(phase()).toBe("night");
});
