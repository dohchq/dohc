import { expect, it } from "vitest";
import { resolve } from "node:path";
import { exampleArchives, renderAllGeneratedPages } from "../pages";
import { matches } from "./guides";

const all = renderAllGeneratedPages(resolve(import.meta.dirname, "../../.."), { headTags: "" });
const routes = new Map(all.map((page) => [page.def.route, page]));
const index = all.flatMap((page) => page.search);

it("keeps every guide reachable through the navigation, search and Markdown", () => {
  for (const { def, html, markdown, search, missingRepoTargets, internalLinks } of all) {
    expect(missingRepoTargets).toEqual([]);
    expect(html).toContain(`href="/${def.markdownPath}"`);
    expect(search.filter((entry) => entry.url === def.route)).toHaveLength(1);
    expect(markdown).not.toContain("{{examples}}");
    if (def.route !== "/examples")
      expect(html).toContain(`href="${def.route}" aria-current="page"`);
    for (const { route, fragment } of internalLinks) {
      if (route === "/" || exampleArchives.has(route)) continue;
      expect(routes.has(route), `${def.route} → ${route}`).toBe(true);
      if (fragment)
        expect(routes.get(route)!.headingIds.has(fragment), `${route}#${fragment}`).toBe(true);
    }
  }
});

it("finds exact commands before pages mentioning them, including in long references", () => {
  expect(matches(index, "DOHC_test_app")[0]?.url).toBe("/docs/cli-mcp-sdk#dohc_test_app");
  expect(matches(index, "GOLD-HOUR-2026")[0]?.url).toBe("/examples/lightbox#the-client-gallery");
  expect(matches(index, "nonsense2040999")).toEqual([]);
});

it("directs canvas setup to the source build in both guide formats", () => {
  const build = "https://github.com/dohchq/dohc#build-from-source";
  for (const { def, html, markdown } of all) {
    if (def.section !== "examples" && def.route !== "/docs") continue;
    expect(markdown, def.route).not.toContain("](https://dohc.computer/#downloads)");
    expect(markdown, def.route).toContain(`](${build})`);
    expect(html, def.route).toContain(`href="${build}"`);
    expect(markdown, def.route).toContain("v0.4.0");
  }
});

it("starts each canvas with the widget that creates its list", () => {
  for (const [slug, widget] of [
    ["my-corner", "Nightstand"],
    ["wayfarer", "Wayfarer"],
    ["shortlist", "Shortlist"],
    ["little-shop", "Print shelf"],
    ["family-supper", "Seating plan"],
  ]) {
    const page = routes.get(`/examples/${slug}`)!;
    expect(page.markdown).toContain(`Search the Library for **${widget}**`);
  }
});

it("pairs every example with its own archive and local setup steps", () => {
  for (const [path, slug] of exampleArchives) {
    const route = `/examples/${slug}`;
    expect(routes.get("/examples")!.html).toContain(`href="${route}"`);
    const page = routes.get(route)!;
    expect(page.html).toContain(`download href="${path}"`);
    expect(page.markdown).toContain(`https://dohc.computer${path}`);
    expect(page.headingIds.has("open-in-dohc")).toBe(true);
    expect(page.markdown, route).toContain("App access");
  }
});
