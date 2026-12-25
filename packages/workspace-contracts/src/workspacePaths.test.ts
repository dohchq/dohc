import { describe, expect, it } from "vitest";
import { workspaceDestinationError, workspaceNameError } from "./workspacePaths";

describe("Windows file and folder names", () => {
  it("refuses device names with or without an extension", () => {
    for (const name of [
      "CON",
      "NUL",
      "CONIN$",
      "CLOCK$",
      ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
      ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
      "COM¹",
      "LPT³",
    ]) {
      for (const spelling of [name, `${name.toLowerCase()}.md`, `${name} .txt`]) {
        const base = spelling.split(".")[0]!.trimEnd();
        expect(workspaceNameError(spelling, "win32")).toBe(
          `Windows keeps "${base}" for itself. Choose another name.`,
        );
      }
    }
  });

  it("refuses names ending in a dot or space", () => {
    for (const name of ["tail.", "tail ", "tail.md.", "tail.md "]) {
      expect(workspaceNameError(name, "win32")).toBe(
        "Windows removes dots and spaces at the end of a name. Remove the ending dot or space.",
      );
    }
  });

  it("allows ordinary names that look like reserved ones", () => {
    for (const name of [
      ".env",
      "旅の計画.md",
      "😀.md",
      "Notes.MD",
      "console.md",
      "COM0.md",
      "LPT10.md",
    ]) {
      expect(workspaceNameError(name, "win32")).toBeNull();
    }
  });
});

describe("destination paths", () => {
  it("keeps folder separators and checks every component", () => {
    expect(workspaceDestinationError("notes/旅.md", "win32")).toBeNull();
    expect(workspaceDestinationError("notes\\旅.md", "win32")).toBeNull();
    expect(workspaceDestinationError("./notes//旅.md", "win32")).toBeNull();
    expect(workspaceDestinationError("a?/b.md", "win32")).toContain("question mark");
    expect(workspaceDestinationError("NUL/b.md", "win32")).toBe(
      'Windows keeps "NUL" for itself. Choose another name.',
    );
  });
});
