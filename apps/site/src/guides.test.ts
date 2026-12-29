import { expect, it } from "vitest";
import { resolve } from "node:path";
import { kits } from "../kits";
import { exampleArchives, renderAllGeneratedPages } from "../pages";
import { labs } from "./canvas/lab";
import { matches } from "./guides";

const all = renderAllGeneratedPages(resolve(import.meta.dirname, "../../.."), { headTags: "" });
const routes = new Map(all.map((page) => [page.def.route, page]));
const kitRoutes = new Set(kits.map(({ slug }) => `/examples/${slug}`));
const index = all.flatMap((page) => page.search);

it("keeps every guide reachable through the navigation, search and Markdown", () => {
  for (const { def, html, markdown, search, missingRepoTargets, internalLinks } of all) {
    expect(missingRepoTargets).toEqual([]);
    expect(html).toContain(`href="/${def.markdownPath}"`);
    expect(search.filter((entry) => entry.url === def.route)).toHaveLength(1);
    expect(markdown + html).not.toMatch(/\{\{(plain-)?(canvases|labs|projects|apps)\}\}/);
    if (def.section === "examples" && def.route !== "/examples") {
      expect(html).toContain('href="/examples">Examples</a> / <span aria-current="page">');
    } else if (def.section === "docs")
      expect(html).toContain(`href="${def.route}" aria-current="page"`);
    for (const { route, fragment } of internalLinks) {
      if (route === "/" || route === "/llms.txt" || exampleArchives.has(route)) continue;
      expect(routes.has(route), `${def.route} → ${route}`).toBe(true);
      if (fragment)
        expect(routes.get(route)!.headingIds.has(fragment), `${route}#${fragment}`).toBe(true);
    }
  }
});

it("splits long pages only between whole sections", () => {
  const start = '<div class="doc-prose doc-part"';
  const long = all.filter(({ html }) => html.includes(start));
  expect(long.map(({ def }) => def.route)).toContain("/docs/cli-mcp-sdk");
  for (const { def, html } of long)
    for (const part of html.split(start).slice(1, -1))
      for (const tag of ["div", "section", "details", "ul", "ol"]) {
        const opened = (start + part).match(new RegExp(`<${tag}\\b`, "g"))?.length;
        const closed = part.match(new RegExp(`</${tag}>`, "g"))?.length;
        expect(closed, `${def.route} ${tag} in ${part.slice(0, 120)}`).toBe(opened);
      }
});

it("finds exact commands before pages mentioning them, including in long references", () => {
  expect(matches(index, "DOHC_test_app")[0]?.url).toBe("/docs/cli-mcp-sdk#dohc_test_app");
  expect(matches(index, "GOLD-HOUR-2026").map(({ url }) => url)).toEqual([
    "/examples/photoshoot#set-it-up",
    "/examples/lightbox#the-client-gallery",
  ]);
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
    expect(page.markdown).toContain("App access");
    expect(page.html).toContain(`href="/${slug}.png"`);
  }
});

it("pairs every example with its own download and setup steps", () => {
  const gallery = routes.get("/examples")!.html;
  for (const { slug } of labs) {
    expect(gallery).toContain(`href="/examples/${slug}"`);
    const page = routes.get(`/examples/${slug}`)!;
    expect(page.headingIds.has("set-it-up")).toBe(true);
    expect(page.html).not.toContain(`/downloads/${slug}.zip`);
  }
  for (const path of exampleArchives.keys()) {
    const slug = /^\/downloads\/(.+)\.zip$/.exec(path)![1]!;
    const route = `/examples/${slug}`;
    expect(gallery).toContain(`href="${route}"`);
    const page = routes.get(route)!;
    expect(page.html).toContain(`download href="${path}"`);
    expect(page.markdown).toContain(`https://dohc.computer${path}`);
    expect(page.headingIds.has(kitRoutes.has(route) ? "set-it-up" : "open-in-dohc")).toBe(true);
  }
});

it("gives every example canvas a preview, its files and prompts that name it", () => {
  for (const { slug, seed, folders } of kits) {
    const canvas = seed.canvases[0]!;
    for (const { title, box, phone } of canvas.widgets) {
      expect(box, `${slug}: ${title}`).toHaveLength(4);
      expect(phone, `${slug}: ${title}`).toHaveLength(4);
    }
    expect(exampleArchives.get(`/downloads/${slug}.zip`)).toEqual(folders);
    const { html, markdown } = routes.get(`/examples/${slug}`)!;
    expect(html).toContain('id="canvas-seed"');
    const [setup, adapt] = [...markdown.matchAll(/```text\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(setup).toContain(`my dohc canvas named “${canvas.name}”`);
    expect(setup).toContain(`Read ${slug}/canvas.json`);
    expect(setup).toContain("dohc_list_canvases");
    expect(setup).toContain("dohc_read_canvas");
    expect(adapt).toContain(`“${canvas.name}” canvas`);
  }
});
