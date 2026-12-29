// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { GENERATED_PAGES, renderGeneratedPage } from "../pages";

beforeAll(async () => {
  const page = GENERATED_PAGES.find((item) => item.route === "/examples/lightbox")!;
  const { html } = renderGeneratedPage(page, resolve(import.meta.dirname, "../../.."), {
    headTags: "",
  });
  const pageDocument = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = pageDocument.body.innerHTML;
  const icon = pageDocument.querySelector<HTMLLinkElement>('link[rel="icon"]')!;
  document.head.append(icon);
  Object.defineProperty(window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {} }),
    configurable: true,
  });
  await import("./navigation");
});

it("opens the site and guide menus independently and returns focus on Escape", async () => {
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')!;
  const menu = document.querySelector<HTMLButtonElement>(".menu-toggle")!;
  const guides = document.querySelector<HTMLButtonElement>(".guide-toggle")!;
  const current = document.querySelector<HTMLAnchorElement>("#site-links [aria-current]")!;
  expect(current.getAttribute("href")).toBe("/examples");
  guides.click();
  menu.click();
  expect(menu.getAttribute("aria-expanded")).toBe("true");
  current.focus();
  current.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(document.activeElement).toBe(menu);
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  expect(guides.getAttribute("aria-expanded")).toBe("true");

  const guideLink = document.querySelector<HTMLAnchorElement>("#guides a")!;
  guideLink.focus();
  guideLink.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(document.activeElement).toBe(guides);
  expect(guides.getAttribute("aria-expanded")).toBe("false");
  guides.click();
  menu.click();
  document.body.click();
  expect(guides.getAttribute("aria-expanded")).toBe("false");
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  const theme = document.querySelector<HTMLButtonElement>(".theme-toggle")!;
  expect(icon.getAttribute("href")).toBe("/favicon.png");
  theme.click();
  expect(icon.getAttribute("href")).toBe("/favicon-dark.png");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("dohc-theme")).toBe("dark");
  theme.click();
  expect(icon.getAttribute("href")).toBe("/favicon.png");

  // Quick clicks share one transition. The browser sends the later ones to the root.
  const root = document.documentElement;
  const frames: FrameRequestCallback[] = [];
  let transitions = 0;
  Object.assign(document, {
    startViewTransition(change: () => void) {
      transitions += 1;
      change();
      return { ready: Promise.resolve(), finished: new Promise(() => {}) };
    },
  });
  let shape = "";
  const effect = { setKeyframes: (frame: { clipPath: string[] }) => (shape = frame.clipPath[0]!) };
  root.animate = () => ({ effect, cancel() {} }) as unknown as Animation;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => frames.push(draw));
  const drawAt = (time: number) => {
    now = time;
    frames.shift()!(time);
  };
  theme.click();
  await Promise.resolve();
  now = 100;
  root.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(theme.title).toBe("Switch to dark theme");
  drawAt(200);
  expect(shape.match(/M/g)).toHaveLength(2);
  drawAt(5000);
  expect(transitions).toBe(1);
  expect(root.dataset.theme).toBe("light");
  expect(localStorage.getItem("dohc-theme")).toBe("light");
});

it("shows the theme someone chose on the next page once they come back", () => {
  const comeBack = (theme: string) => {
    localStorage.setItem("dohc-theme", theme);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  };
  comeBack("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.querySelector<HTMLElement>(".theme-toggle")!.title).toBe("Switch to light theme");
  comeBack("light");
  expect(document.documentElement.dataset.theme).toBe("light");
});

it("fetches a page once when the pointer rests on its link, but never a download", () => {
  vi.useFakeTimers();
  const fetchPage = vi.fn(async (_path: string, _options: RequestInit) => new Response());
  vi.stubGlobal("fetch", fetchPage);
  const pass = (link: Element, ms: number) => {
    link.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(ms);
  };
  const docs = document.querySelector('#site-links a[href="/docs"]')!;
  const file = document.createElement("a");
  file.href = "/export";
  file.setAttribute("download", "");
  document.body.append(file);
  pass(docs, 20);
  pass(file, 100);
  expect(fetchPage).not.toHaveBeenCalled();
  pass(docs, 100);
  pass(docs, 100);
  expect(fetchPage.mock.calls.map(([path]) => path)).toEqual(["/docs"]);
  // Docs answer an agent with Markdown, so the request has to look like a visit.
  expect(new Headers(fetchPage.mock.calls[0]![1].headers).get("accept")).toMatch(/^text\/html,/);
  file.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
