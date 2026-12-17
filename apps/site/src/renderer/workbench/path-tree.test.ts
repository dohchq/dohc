import { describe, expect, it } from "vitest";
import type { FileRow } from "../../../../desktop/src/renderer/workbench/file-tree-optimistic";
import { buildTree } from "./path-tree";

function row(path: string): FileRow {
  return { path, kind: "file" };
}

describe("buildTree — sort order (folders → alphabetical)", () => {
  it("folders sort before leaves at every level", () => {
    const tree = buildTree([row("zeta.md"), row("alpha/inner.md")], ["alpha"]);
    expect(tree.children.map((c) => c.segment)).toEqual(["alpha", "zeta.md"]);
  });

  it("nests files at their full path and keeps fullPath unique per node", () => {
    const tree = buildTree([row("team/anna.md"), row("team/ben.md"), row("readme.md")]);
    expect(tree.children.map((c) => c.fullPath)).toEqual(["team", "readme.md"]);
    const team = tree.children[0]!;
    expect(team.file).toBeNull();
    expect(team.children.map((c) => c.fullPath)).toEqual(["team/anna.md", "team/ben.md"]);
    expect(team.children[0]!.file).toEqual({ path: "team/anna.md", kind: "file" });
  });

  it("a folder implied by a nested file and an explicit folder merge into one node", () => {
    const tree = buildTree([row("docs/a.md")], ["docs"]);
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0]!.children.map((c) => c.segment)).toEqual(["a.md"]);
  });
});
