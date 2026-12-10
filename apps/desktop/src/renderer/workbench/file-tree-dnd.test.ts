import { describe, it, expect } from "vitest";
import { planDrop } from "./file-tree-dnd";

describe("planDrop — drag-and-drop target computation", () => {
  it("file → folder: moves the file INTO the target folder", () => {
    expect(planDrop({ path: "team/anna.md", kind: "file" }, { parentDir: "crew" })).toEqual({
      kind: "move-file",
      fromPath: "team/anna.md",
      toPath: "crew/anna.md",
    });
  });

  it("folder → folder: moves the source folder INTO the target", () => {
    expect(planDrop({ path: "team", kind: "folder" }, { parentDir: "org" })).toEqual({
      kind: "move-folder",
      fromPath: "team",
      toPath: "org/team",
    });
  });

  it("NO-OP: dropping into the current parent", () => {
    const r = planDrop({ path: "team/anna.md", kind: "file" }, { parentDir: "team" });
    expect(r).toEqual({ kind: "noop", reason: "here" });
  });

  it("NO-OP: folder dropped onto a DESCENDANT (would create unreachable cycle)", () => {
    const r = planDrop({ path: "team", kind: "folder" }, { parentDir: "team/leads" });
    expect(r).toEqual({ kind: "noop", reason: "inside-itself" });
  });
});
