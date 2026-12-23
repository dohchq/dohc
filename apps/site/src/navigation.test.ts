// @vitest-environment jsdom
import { expect, it } from "vitest";
import { resolve } from "node:path";
import { GENERATED_PAGES, renderGeneratedPage } from "../pages";

it("opens the site and guide menus independently and returns focus on Escape", async () => {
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
});
