import { describe, expect, it } from "vitest";
import { headingSlug, matchHeadingIndex } from "../../editor/headingAnchor";
import type { WorkspaceFile } from "../server/workspaceReads";
import { resolvePageLink } from "./pageLinks";

const listed = (...paths: string[]): WorkspaceFile[] =>
  paths.map((path, index) => ({
    path,
    objectId: `o${index}`,
    page: /\.(md|markdown)$/i.test(path),
  }));

const files = listed(
  "docs/a.md",
  "docs/plan.md",
  "docs/trip notes.md",
  "docs/board.excalidraw",
  "docs/data.csv",
  "readme.md",
  "shared/b.md",
);

const resolve = (href: string) => resolvePageLink(href, "docs/a.md", files);

describe("resolvePageLink", () => {
  it("drops every other scheme, protocol-relative links and control characters", () => {
    for (const href of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<p>x</p>",
      "file:///etc/passwd",
      "vbscript:msgbox",
      "tel:+15550100",
      "dohc://open",
      "//evil.com/a.md",
      "plan.md\u0000",
      "java\nscript:alert(1)",
      "",
      "   ",
    ])
      expect(resolve(href), href).toBeNull();
  });

  it("finds files relative to the page, or to the workspace with a leading slash", () => {
    expect(resolve("plan.md")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(resolve("./plan.md")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(resolve("../readme.md")).toEqual({ kind: "page", path: "readme.md" });
    expect(resolve("../shared/./b.md")).toEqual({ kind: "page", path: "shared/b.md" });
    expect(resolve("/docs/plan.md")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(resolve("/readme.md?raw=1")).toEqual({ kind: "page", path: "readme.md" });
    expect(resolvePageLink("b.md", "shared/b.md", files)).toEqual({
      kind: "page",
      path: "shared/b.md",
    });
    expect(resolvePageLink("docs/plan.md", "readme.md", files)).toEqual({
      kind: "page",
      path: "docs/plan.md",
    });
  });

  it("never leaves the workspace", () => {
    expect(resolve("../../etc/passwd")).toBeNull();
    expect(resolve("../../readme.md")).toBeNull();
    expect(resolve("/../readme.md")).toBeNull();
    expect(resolve("..%2F..%2Freadme.md")).toBeNull();
  });
});

describe("a wikilink", () => {
  const wikilink = (target: string, from = "docs/a.md") =>
    resolvePageLink(target, from, files, "wikilink");

  it("opens the page it names in the page's folder, by its path, or by its name alone anywhere", () => {
    expect(wikilink("plan")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(wikilink("Trip Notes#Day%202")).toEqual({
      kind: "page",
      path: "docs/trip notes.md",
      heading: "Day 2",
    });
    expect(wikilink("docs/plan")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(wikilink("b")).toEqual({ kind: "page", path: "shared/b.md" });
    expect(wikilink("readme", "shared/b.md")).toEqual({ kind: "page", path: "readme.md" });
    expect(wikilink("board")).toEqual({ kind: "sketch", path: "docs/board.excalidraw" });
    // The engine trims Unicode white space, which takes in a tab and U+0085.
    expect(wikilink("plan\t#Next")).toEqual({
      kind: "page",
      path: "docs/plan.md",
      heading: "Next",
    });
    expect(wikilink("\u0085plan")).toEqual({ kind: "page", path: "docs/plan.md" });
  });
});

describe("headingAnchor", () => {
  it("matches desktop heading anchors with underscores, combining marks, NFC, duplicates, and literal percent signs", () => {
    expect(matchHeadingIndex(["<tag>", "Section", "Section"], "section")).toBe(1);
    expect(matchHeadingIndex(["___", "Section", "Section"], "section-1")).toBe(2);
    expect(matchHeadingIndex(["API_v2", "APIv2"], "#APIv2")).toBe(1);
    expect(matchHeadingIndex(["API_v2", "APIv2"], "#apiv2")).toBe(0);
    expect(matchHeadingIndex(["my_var notes", "myvar notes"], "myvar-notes")).toBe(0);
    expect(matchHeadingIndex(["my_var notes", "myvar notes"], "myvar-notes-1")).toBe(1);
    expect(matchHeadingIndex(["Map<K> notes"], "map-notes")).toBe(0);
    expect(headingSlug("my_var notes!")).toBe("my_var-notes");
    expect(headingSlug("Cafe\u0301")).toBe("caf\u00e9");
    expect(headingSlug("हिंदी शीर्षक")).toBe("हिंदी-शीर्षक");

    const headings = ["my_var notes", "Cafe\u0301", "Notes", "Notes", "100%20 done"];
    expect(matchHeadingIndex(headings, "#my_var-notes")).toBe(0);
    expect(matchHeadingIndex(headings, "caf\u00e9")).toBe(1);
    expect(matchHeadingIndex(headings, "notes")).toBe(2);
    expect(matchHeadingIndex(headings, "notes-1")).toBe(3);
    expect(matchHeadingIndex(headings, "100%20 done")).toBe(4);
    expect(matchHeadingIndex(headings, "missing")).toBe(-1);
  });
});
