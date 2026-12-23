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

it("finds instructions in everyday questions and exact tools in the command reference", () => {
  expect(matches(index, "How do I share a canvas?")[0]?.url).toBe(
    "/docs/canvas#share-a-canvas-by-link",
  );
  expect(matches(index, "How do I restore a file?")[0]?.url).toBe(
    "/docs/canvas#undo-a-change-or-restore-a-file",
  );
  expect(matches(index, "Claude Desktop")[0]?.url).toBe(
    "/docs/build-with-agents#already-running-your-own-agent",
  );
  expect(matches(index, "dohc_read_document")[0]?.url).toBe("/docs/cli-mcp-sdk#dohc_read_document");
});

it("pairs every example with its own archive and local setup steps", () => {
  for (const [path, slug] of exampleArchives) {
    const route = `/examples/${slug}`;
    expect(routes.get("/examples")!.html).toContain(`href="${route}"`);
    const page = routes.get(route)!;
    expect(page.html).toContain(`download href="${path}"`);
    expect(page.markdown).toContain(`https://dohc.computer${path}`);
    expect(page.headingIds.has("open-in-dohc")).toBe(true);
  }
});
