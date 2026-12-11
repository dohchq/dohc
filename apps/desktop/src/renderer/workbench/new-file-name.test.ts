import { describe, expect, it } from "vitest";
import { workspaceDestinationError } from "@dohc/workspace-contracts/workspace-paths";
import {
  nextPagePath,
  pageFileStem,
  withMarkdownDefault,
  withRenameDefault,
} from "./new-file-name";

describe("pageFileStem", () => {
  it("turns characters a file name cannot hold into spaces", () => {
    expect(pageFileStem("Q3: plan/budget?", "linux")).toBe("Q3 plan budget");
    expect(pageFileStem('a\\b*c"d<e>f|g', "win32")).toBe("a b c d e f g");
    expect(pageFileStem("line one\nline two\t", "win32")).toBe("line one line two");
  });

  it("drops leading dots and trailing dots and spaces", () => {
    expect(pageFileStem(".env notes", "linux")).toBe("env notes");
    expect(pageFileStem("  Wait...  ", "win32")).toBe("Wait");
  });

  it("is Untitled when nothing nameable is left", () => {
    expect(pageFileStem("", "win32")).toBe("Untitled");
    expect(pageFileStem("   ", "win32")).toBe("Untitled");
    expect(pageFileStem("???", "darwin")).toBe("Untitled");
    expect(pageFileStem("CON", "win32")).toBe("Untitled");
  });

  it("caps a long title at 120 characters", () => {
    const stem = pageFileStem(`${"é".repeat(119)} tail`, "win32");
    expect(Array.from(stem)).toHaveLength(119);
  });
});

describe("nextPagePath", () => {
  it("numbers the name past every taken one, ignoring case", () => {
    expect(nextPagePath("", "Untitled", new Set(["untitled.md"]), "win32")).toBe("Untitled 2.md");
    expect(nextPagePath("Trip", "Plan", new Set(["trip/plan.md", "trip/plan 2.md"]), "win32")).toBe(
      "Trip/Plan 3.md",
    );
  });

  it("cuts the name short so a path in a deep folder stays inside the engine's limit", () => {
    const folder = Array.from({ length: 5 }, () => "f".repeat(200)).join("/");
    const stem = pageFileStem("旅".repeat(120), "win32");
    const path = nextPagePath(folder, stem, new Set(), "win32");
    expect(workspaceDestinationError(path, "win32")).toBeNull();
    expect(path).toBe(`${folder}/${"旅".repeat(5)}.md`);
    const next = nextPagePath(folder, stem, new Set([path.toLowerCase()]), "win32");
    expect(workspaceDestinationError(next, "win32")).toBeNull();
    expect(next).toBe(`${folder}/${"旅".repeat(4)} 2.md`);
  });
});

describe("withMarkdownDefault", () => {
  it("respects an explicit extension exactly", () => {
    expect(withMarkdownDefault("notes.txt")).toBe("notes.txt");
    expect(withMarkdownDefault("data.csv")).toBe("data.csv");
    expect(withMarkdownDefault("NOTES.TXT")).toBe("NOTES.TXT");
    expect(withMarkdownDefault("archive.tar.gz")).toBe("archive.tar.gz");
  });

  it("keeps a dotted tail with a space or no letter in the page's name", () => {
    expect(withMarkdownDefault("Release v1.2 notes")).toBe("Release v1.2 notes.md");
    expect(withMarkdownDefault("Meeting 3.5")).toBe("Meeting 3.5.md");
    expect(withMarkdownDefault("data.parquet")).toBe("data.parquet");
  });

  it("treats backslashes as separators like backend validation does", () => {
    expect(withMarkdownDefault("docs.v2\\plan")).toBe("docs.v2\\plan.md");
    expect(withMarkdownDefault(".notes\\plan")).toBe(".notes\\plan.md");
    expect(withMarkdownDefault("docs\\plan.txt")).toBe("docs\\plan.txt");
  });
});

describe("withRenameDefault", () => {
  it("gives a typed name without an extension the file's own extension", () => {
    expect(withRenameDefault("notes.md", "notes")).toBe("notes.md");
    expect(withRenameDefault("report.csv", "report")).toBe("report.csv");
    expect(withRenameDefault("report.csv", "summary")).toBe("summary.csv");
    expect(withRenameDefault("report.csv", "summary.")).toBe("summary.csv");
    expect(withRenameDefault("docs/plan.txt", "docs/outline")).toBe("docs/outline.txt");
  });

  it("respects a typed extension or dotfile exactly", () => {
    expect(withRenameDefault("hello.m", "hello.txt")).toBe("hello.txt");
    expect(withRenameDefault("archive.tar.gz", "backup.tar.gz")).toBe("backup.tar.gz");
    expect(withRenameDefault("report.csv", ".env")).toBe(".env");
    expect(withRenameDefault("notes.md", "notes.TXT")).toBe("notes.TXT");
    expect(withRenameDefault("data.parquet", "data 2.PARQUET")).toBe("data 2.PARQUET");
  });

  it("keeps a dotted tail dohc does not know as a file type in the name", () => {
    expect(withRenameDefault("a.md", "Release v1.2 notes")).toBe("Release v1.2 notes.md");
    expect(withRenameDefault("a.md", "Meeting 3.5")).toBe("Meeting 3.5.md");
    expect(withRenameDefault("a.md", "report.v2.final")).toBe("report.v2.final.md");
    expect(withRenameDefault("docs/a.md", "docs/v1.2")).toBe("docs/v1.2.md");
    expect(withRenameDefault("report.csv", "summary.final")).toBe("summary.final.csv");
  });
});
