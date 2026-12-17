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

const resolve = (href: string, joined = false) => resolvePageLink(href, "docs/a.md", files, joined);

describe("resolvePageLink", () => {
  it("goes to a heading on the same page", () => {
    expect(resolve("#Getting started")).toEqual({ kind: "heading", heading: "Getting started" });
    expect(resolve("#next%20steps")).toEqual({ kind: "heading", heading: "next steps" });
    expect(resolve("#%E0%A4%A")).toEqual({ kind: "heading", heading: "%E0%A4%A" });
    expect(resolve("#")).toBeNull();
    expect(resolve("#  ")).toBeNull();
  });

  it("opens web and mail links", () => {
    expect(resolve("https://example.com/a?b#c")).toEqual({
      kind: "external",
      url: "https://example.com/a?b#c",
    });
    expect(resolve("  HTTP://example.com ")).toEqual({
      kind: "external",
      url: "http://example.com",
    });
    expect(resolve("mailto:team@example.com")).toEqual({
      kind: "mailto",
      url: "mailto:team@example.com",
    });
    expect(resolve("https://")).toBeNull();
    expect(resolve("https:///path")).toBeNull();
    expect(resolve("mailto:")).toBeNull();
  });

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
    expect(resolvePageLink("b.md", "shared/b.md", files, false)).toEqual({
      kind: "page",
      path: "shared/b.md",
    });
    expect(resolvePageLink("docs/plan.md", "readme.md", files, false)).toEqual({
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

  it("decodes spaces and carries the heading to the page", () => {
    expect(resolve("trip%20notes.md#Day%202")).toEqual({
      kind: "page",
      path: "docs/trip notes.md",
      heading: "Day 2",
    });
    expect(resolve("plan.md#")).toEqual({ kind: "page", path: "docs/plan.md" });
  });

  it("finds a file named without its extension, a page first", () => {
    expect(resolve("plan")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(resolve("/readme#intro")).toEqual({ kind: "page", path: "readme.md", heading: "intro" });
    expect(resolve("data")).toEqual({ kind: "file", path: "docs/data.csv" });
    expect(resolvePageLink("report", "a.md", listed("report.mdx"), false)).toEqual({
      kind: "file",
      path: "report.mdx",
    });
  });

  it("tries the given path before .md and .markdown, regardless of list order", () => {
    const paths = listed("docs/plan.markdown", "docs/plan.md", "docs/plan");
    for (const order of [paths, paths.slice().reverse()]) {
      for (const href of ["plan", "Plan"])
        expect(resolvePageLink(href, "docs/a.md", order, false)).toEqual({
          kind: "file",
          path: "docs/plan",
        });
    }
    expect(resolve("Plan")).toEqual({ kind: "page", path: "docs/plan.md" });
    expect(resolvePageLink("plan", "docs/a.md", paths.slice(0, 1), false)).toEqual({
      kind: "page",
      path: "docs/plan.markdown",
    });
    expect(
      resolvePageLink("plan", "docs/a.md", listed("docs/plan.markdown", "Docs/Plan.MD"), false),
    ).toEqual({ kind: "page", path: "Docs/Plan.MD" });
  });

  it("prefers exact spelling and skips ambiguous matches within each candidate", () => {
    const paths = listed("docs/PLAN.md", "docs/plan.md");
    expect(resolvePageLink("plan", "docs/a.md", paths, false)).toEqual({
      kind: "page",
      path: "docs/plan.md",
    });
    expect(resolvePageLink("Plan", "docs/a.md", paths, false)).toBeNull();
    expect(resolvePageLink("Plan.md", "docs/a.md", paths, false)).toBeNull();
    expect(
      resolvePageLink("Plan", "docs/a.md", [...paths, ...listed("docs/Plan.markdown")], false),
    ).toEqual({ kind: "page", path: "docs/Plan.markdown" });
    expect(resolvePageLink("Plan", "docs/a.md", paths.slice(1), true)).toEqual({
      kind: "page",
      path: "docs/plan.md",
    });
  });

  it("keeps dotted names, headings, and the visible path's spelling and kind", () => {
    const paths = listed("notes/report.v2.markdown", "report.v2.mdx", "folder/a b.md");
    const link = (href: string) => resolvePageLink(href, "notes/source.md", paths, true);
    expect(link("./Report.v2?query#Day%202")).toEqual({
      kind: "page",
      path: "notes/report.v2.markdown",
      heading: "Day 2",
    });
    expect(link("../REPORT.V2.MDX")).toEqual({ kind: "file", path: "report.v2.mdx" });
    expect(link("/folder/a%20b?query")).toEqual({ kind: "page", path: "folder/a b.md" });
    expect(link("a%20b")).toBeNull();
    expect(link("REPORT.V2.MDX")).toBeNull();
    expect(link("../../REPORT.V2.MDX")).toBeNull();
  });

  it("goes nowhere for a file the workspace doesn't list, a folder, or before the list has loaded", () => {
    expect(resolve("missing.md")).toBeNull();
    expect(resolve("./")).toBeNull();
    expect(resolve("../docs/")).toBeNull();
    expect(resolve("?page=1")).toBeNull();
    expect(resolvePageLink("?page=1", "a.md", listed("?page=1.md"), false)).toEqual({
      kind: "page",
      path: "?page=1.md",
    });
    expect(resolvePageLink("plan.md", "docs/a.md", null, false)).toBeNull();
  });

  it("opens a sketch for its owner, and as a file for a member who joined", () => {
    expect(resolve("board.excalidraw")).toEqual({ kind: "sketch", path: "docs/board.excalidraw" });
    expect(resolve("board.excalidraw", true)).toEqual({
      kind: "file",
      path: "docs/board.excalidraw",
    });
  });

  it("opens any other file in the file viewer", () => {
    expect(resolve("data.csv#top")).toEqual({ kind: "file", path: "docs/data.csv" });
  });
});

describe("a wikilink", () => {
  const wikilink = (target: string, from = "docs/a.md", list = files) =>
    resolvePageLink(target, from, list, false, "wikilink");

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

  it("goes to a heading on this page, as the desktop does", () => {
    expect(wikilink("#Getting started")).toEqual({ kind: "heading", heading: "Getting started" });
    expect(resolvePageLink("#Next", "docs/a.md", null, false, "wikilink")).toEqual({
      kind: "heading",
      heading: "Next",
    });
  });

  it("goes nowhere for a name two files share, a missing page, NUL, or a web address", () => {
    const twice = listed("notes/report.md", "other/report.md", "a.md");
    expect(wikilink("report", "a.md", twice)).toBeNull();
    expect(wikilink("report", "notes/x.md", twice)).toEqual({
      kind: "page",
      path: "notes/report.md",
    });
    expect(wikilink("missing")).toBeNull();
    expect(wikilink("plan\u0000")).toBeNull();
    expect(wikilink("https://example.com")).toBeNull();
    expect(resolvePageLink("plan", "docs/a.md", null, false, "wikilink")).toBeNull();
  });
});

describe("headingAnchor", () => {
  it("matches desktop heading anchors with underscores, combining marks, NFC, duplicates, and literal percent signs", () => {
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

  it("matches desktop fallback section-<hash> anchors for symbol and emoji-only headings", () => {
    const fire = headingSlug("🔥");
    expect(fire).toMatch(/^section-[0-9a-z]+$/);
    expect(headingSlug("")).toBe("section");
    expect(headingSlug("!!!")).not.toBe(fire);

    const headings = ["Intro", "🔥", "🔥"];
    expect(matchHeadingIndex(headings, `#${fire}`)).toBe(1);
    expect(matchHeadingIndex(headings, `${fire}-1`)).toBe(2);
    expect(matchHeadingIndex(headings, "🔥")).toBe(1);
    expect(matchHeadingIndex(headings, "!!!")).toBe(-1);
  });
});
