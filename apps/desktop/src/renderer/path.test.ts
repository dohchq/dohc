import { describe, expect, it } from "vitest";
import { basenameOf, dirnameOf, sharedNameFolders } from "./path";

describe("workspace-relative paths", () => {
  it.each([
    ["", "", ""],
    ["file.md", "file.md", ""],
    ["folder/file.md", "file.md", "folder"],
    ["folder/", "", "folder"],
    ["name\\with-backslash.md", "name\\with-backslash.md", ""],
  ])("preserves the workspace path boundary in %j", (path, basename, dirname) => {
    expect(basenameOf(path!)).toBe(basename);
    expect(dirnameOf(path!)).toBe(dirname);
  });
});

describe("sharedNameFolders", () => {
  it("names the folder only of files whose shown names match", () => {
    expect(
      sharedNameFolders([
        { path: "Trip/Notes.md", name: "Notes" },
        { path: "Work/Notes.md", name: "Notes" },
        { path: "Notes.csv", name: "Notes.csv" },
        { path: "Plan.md", name: "Plan" },
      ]),
    ).toEqual(
      new Map([
        ["Trip/Notes.md", "Trip"],
        ["Work/Notes.md", "Work"],
      ]),
    );
  });
});
