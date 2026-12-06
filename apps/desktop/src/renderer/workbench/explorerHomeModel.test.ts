import { describe, expect, it } from "vitest";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { classifyFiles } from "./explorerHomeModel";
import { tabMark } from "./tabGlyph";

describe("classifyFiles", () => {
  it("excludes files inside hidden dot-folders like .obsidian from Home", () => {
    const result = classifyFiles(
      [
        { path: "README.md", kind: "file" },
        { path: ".obsidian/app.json", kind: "file" },
        { path: ".obsidian/workspace.json", kind: "file" },
        { path: "Assets/diagram.png", kind: "file" },
      ],
      new Set(),
      new Set(),
      new Set(),
    );
    expect(result.pages.map((entry) => entry.path)).toEqual(["README.md"]);
    expect(result.others.shown.map((entry) => entry.path)).toEqual(["Assets/diagram.png"]);
    expect(result.others.count).toBe(1);
  });
});

describe("HTML files", () => {
  it("open as code with their own glyph in Home, Files and tabs", () => {
    for (const path of ["chart.html", "deck/slides.HTM"]) {
      expect(fileKindForPath(path)).toMatchObject({ displayKind: "code", glyphId: "globe" });
      expect(tabMark(path, undefined).glyph).toBe("html");
    }
    expect(fileKindForPath("main.ts").glyphId).toBe("file-code");
    expect(tabMark("main.ts", undefined).glyph).toBe("code");
  });

  it("go to Visuals unless an app or Collection owns their folder", () => {
    const result = classifyFiles(
      [
        { path: "chart.html", kind: "file" },
        { path: "site/index.html", kind: "file" },
        { path: "tasks/view.htm", kind: "file" },
        { path: "deck/slides.htm", kind: "file" },
      ],
      new Set(["tasks"]),
      new Set(["site"]),
      new Set(),
    );
    expect(result.visuals.shown.map((entry) => entry.path)).toEqual([
      "chart.html",
      "deck/slides.htm",
    ]);
    expect(result.others.count).toBe(0);
  });

  it.each([".", ""])("stay out of Visuals under an app at the workspace root (%j)", (root) => {
    const result = classifyFiles(
      [
        { path: "index.html", kind: "file" },
        { path: "pages/detail.html", kind: "file" },
        { path: "notes.md", kind: "file" },
      ],
      new Set(),
      new Set([root]),
      new Set(),
    );
    expect(result.visuals.count).toBe(0);
    expect(result.others.shown.map((entry) => entry.path)).toEqual([
      "pages/detail.html",
      "index.html",
    ]);
    expect(result.pages.map((entry) => entry.path)).toEqual(["notes.md"]);
  });
});
