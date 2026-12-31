// @vitest-environment jsdom
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GENERATED_PAGES, renderGeneratedPage } from "../pages";
import { setupGuides } from "./guides";

const overview = renderGeneratedPage(
  GENERATED_PAGES.find((page) => page.route === "/docs")!,
  resolve(import.meta.dirname, "../../.."),
  { headTags: "" },
);

beforeEach(() => {
  const page = new DOMParser().parseFromString(overview.html, "text/html");
  document.body.innerHTML = page.body.innerHTML;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  setupGuides(document.querySelector("dialog")!);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("marks a deposit and reverses it without saving a guest record", () => {
  const leo = Array.from(document.querySelectorAll(".trip-exercise label"))
    .find((label) => label.textContent === "Leo")!
    .querySelector("input")!;
  expect(leo.closest("[data-demo]")).not.toBeNull();
  const count = document.querySelector("output")!;
  const meter = document.querySelector("progress")!;
  expect(count.textContent).toBe("2 of 4 deposits paid");
  leo.click();
  expect(count.textContent).toBe("3 of 4 deposits paid");
  expect(meter.value).toBe(3);
  leo.click();
  expect(meter.value).toBe(2);
  expect(count.textContent).toBe("2 of 4 deposits paid");
});

it("copies this site's Markdown without the example controls or navigation", async () => {
  const fetchPage = vi.fn(async () => new Response(overview.markdown));
  const writeText = vi.fn();
  vi.stubGlobal("fetch", fetchPage);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const copy = document.querySelector<HTMLButtonElement>("[data-copy-page]")!;
  copy.click();
  await vi.waitFor(() => expect(copy.textContent).toBe("Copied"));
  expect(fetchPage).toHaveBeenCalledWith("/docs.md");
  expect(writeText).toHaveBeenCalledWith(overview.markdown);
  expect(overview.markdown).toContain("https://dohc.computer/#demo");
  expect(overview.markdown).not.toContain("<input");
});

it("filters results to the current guide and shows the matching passage as text", async () => {
  const rows = [
    {
      url: "/docs#topic",
      title: "Local work",
      page: "Start here",
      text: "<script>Keep a copy</script>",
    },
    { url: "/docs/canvas", title: "Canvas", page: "Canvas", text: "Copy a list" },
  ];
  vi.stubGlobal("fetch", async () => Response.json(rows));
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = vi.fn();
  document.querySelector<HTMLButtonElement>(".find-guide")!.click();
  const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "copy";
  search.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(dialog.querySelectorAll("nav a")).toHaveLength(2));
  dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  expect(dialog.querySelectorAll("nav a")).toHaveLength(1);
  expect(dialog.querySelector("nav a")!.getAttribute("href")).toBe("/docs#topic");
  expect(dialog.querySelector("nav mark")!.textContent).toBe("copy");
  expect(dialog.querySelector("nav script")).toBeNull();
});

it("draws a few results at a time when a search matches hundreds", async () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({
    url: `/docs#${i}`,
    title: `Canvas ${i}`,
    page: "Start here",
    text: "",
  }));
  vi.stubGlobal("fetch", async () => Response.json(rows));
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = vi.fn();
  document.querySelector<HTMLButtonElement>(".find-guide")!.click();
  const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "canvas";
  search.dispatchEvent(new Event("input"));
  await vi.waitFor(() =>
    expect(dialog.querySelector('[role="status"]')!.textContent).toBe("300 results"),
  );
  const results = dialog.querySelector("nav")!;
  expect(results.children).toHaveLength(40);
  results.dispatchEvent(new Event("scroll"));
  expect(results.children).toHaveLength(80);
  for (let i = 0; i < 10; i++) results.dispatchEvent(new Event("scroll"));
  expect(results.lastElementChild!.textContent).toContain("Canvas 299");
});

it("shows one prompt at a time and follows its list, the address and find in page", () => {
  const { html, markdown } = renderGeneratedPage(
    GENERATED_PAGES.find((page) => page.route === "/examples")!,
    resolve(import.meta.dirname, "../../.."),
    { headTags: "" },
  );
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  Element.prototype.scrollIntoView = vi.fn();
  history.replaceState(null, "", "/examples#move-house");
  setupGuides(document.querySelector("dialog")!);
  const panels = [...document.querySelectorAll(".prompts > div > section")];
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".prompts > nav a")];
  const showing = () => [
    panels.filter((panel) => !panel.hasAttribute("hidden")).map(({ id }) => `#${id}`),
    links.filter((link) => link.hasAttribute("aria-current")).map(({ hash }) => hash),
  ];
  expect(panels).toHaveLength(9);
  expect(links.map(({ hash }) => hash)).toEqual(panels.map(({ id }) => `#${id}`));
  expect(panels.every((panel) => panel.querySelectorAll(".cx-still").length === 1)).toBe(true);
  expect(panels.map((panel) => panel.querySelector("pre code")!.textContent!.trim())).toEqual(
    [...markdown.matchAll(/```text\r?\n([\s\S]*?)\r?\n```/g)].map((match) => match[1]),
  );
  expect(showing()).toEqual([["#move-house"], ["#move-house"]]);
  links[4]!.click();
  expect(showing()).toEqual([[links[4]!.hash], [links[4]!.hash]]);
  expect(location.hash).toBe(links[4]!.hash);
  panels[2]!.dispatchEvent(new Event("beforematch"));
  expect(showing()).toEqual([[links[2]!.hash], [links[2]!.hash]]);
  const text = panels[2]!.querySelector("pre code")!;
  const more = panels[2]!.querySelector(".prompt-more")!;
  const full = () => [
    more.getAttribute("aria-expanded"),
    more.textContent,
    more.parentElement!.classList.contains("short"),
  ];
  expect(full()).toEqual(["false", "Show full prompt", true]);
  (more as HTMLElement).click();
  expect(full()).toEqual(["true", "Show less", false]);
  (more as HTMLElement).click();
  expect(full()).toEqual(["false", "Show full prompt", true]);
  text.scrollTop = 40;
  text.dispatchEvent(new Event("scroll"));
  expect(full()).toEqual(["true", "Show less", false]);
  history.replaceState(null, "", "/");
});
