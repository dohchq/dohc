import { describe, expect, it } from "vitest";
import { grantLevels, narrowerReach } from "./shareViewReach";

const workspace = (access: "view" | "comment" | "edit") => ({
  paths: [],
  versionId: null,
  access,
  wholeWorkspace: true as const,
});

const reach = (groupDefault: string, groups: Array<{ channelWireId: string; level: string }>) => ({
  signature: "r",
  visibilitySignature: "v",
  rootLevel: "comment",
  folders: [],
  groupDefault,
  groups,
});

describe("a joined workspace's Group levels", () => {
  it("takes each listed Group's level, and the default for any other", () => {
    const levels = grantLevels(
      workspace("comment"),
      reach("comment", [{ channelWireId: "wire-news", level: "view" }]),
    );
    expect(levels.group("wire-news")).toBe("view");
    expect(levels.group("wire-team")).toBe("comment");
    expect(levels.postsInSomeGroup).toBe(true);
  });

  it("posts in some Group when only a listed Group takes posts", () => {
    const levels = grantLevels(
      workspace("view"),
      reach("view", [{ channelWireId: "wire-open", level: "comment" }]),
    );
    expect(levels.group("wire-open")).toBe("comment");
    expect(levels.group("wire-team")).toBe("view");
    expect(levels.postsInSomeGroup).toBe(true);
    expect(grantLevels(workspace("view"), reach("view", [])).postsInSomeGroup).toBe(false);
  });

  it("takes the member level in every Group until a reach is stored, and none from one it can't read", () => {
    const unlisted = grantLevels(workspace("view"), undefined);
    expect(unlisted.group("wire-team")).toBe("view");
    expect(unlisted.postsInSomeGroup).toBe(false);
    const unreadable = grantLevels(workspace("comment"), { ...reach("comment", []), groups: 7 });
    expect(unreadable.group("wire-team")).toBeNull();
    expect(unreadable.postsInSomeGroup).toBe(false);
  });

  // Group posts go through chat, not the file lane, so a copy that waits to
  // send files still posts at its level.
  it("keeps the member level in Groups while editing is not ready", () => {
    for (const stored of [undefined, reach("edit", [])]) {
      const waiting = grantLevels(workspace("edit"), stored, true);
      expect(waiting.member).toBe("view");
      expect(waiting.group("wire-team")).toBe("edit");
      expect(waiting.postsInSomeGroup).toBe(true);
    }
  });
});

describe("a joined workspace's reach narrowed under a new visibility", () => {
  const listedAt = (
    rootLevel: "view" | "comment" | "edit" | null,
    folders: Array<{ path: string; level: "view" | "comment" | "edit" }>,
    groupDefault: "view" | "comment" | "edit",
    groups: Array<{ channelWireId: string; level: "view" | "comment" | "edit" }>,
    signatures: string,
  ) => ({
    signature: `${signatures}-levels`,
    visibilitySignature: `${signatures}-visibility`,
    rootLevel,
    folders,
    groupDefault,
    groups,
  });

  it("keeps no level above the listed one and keeps the stored signatures", () => {
    const stored = listedAt(
      "edit",
      [{ path: "Plans", level: "view" }],
      "edit",
      [{ channelWireId: "wire-news", level: "view" }],
      "old",
    );
    const listed = listedAt(
      "comment",
      [
        { path: "Plans", level: "edit" },
        { path: "Budget", level: "edit" },
      ],
      "comment",
      [{ channelWireId: "wire-team", level: "view" }],
      "new",
    );
    const narrowed = narrowerReach(stored, listed);
    // The relay never serves this signature, so a pull under the old
    // visibility installs the listed levels again.
    expect(narrowed.signature).toBe("narrowed:old-levels");
    expect(narrowed.visibilitySignature).toBe("old-visibility");
    const levels = grantLevels(workspace("comment"), narrowed);
    expect(levels.in("")).toBe("comment");
    expect(levels.at("notes/plan.md")).toBe("comment");
    // A folder the listed reach raises stays at the stored level, and one
    // both reaches give Edit keeps it.
    expect(levels.in("Plans")).toBe("view");
    expect(levels.in("Plans/2027")).toBe("view");
    expect(levels.in("Budget")).toBe("edit");
    expect(levels.highest).toBe("edit");
    expect(levels.group("wire-news")).toBe("view");
    expect(levels.group("wire-team")).toBe("view");
    expect(levels.group("wire-other")).toBe("comment");
  });

  it("hides what either reach hides", () => {
    const narrowed = narrowerReach(
      listedAt("edit", [], "edit", [], "old"),
      listedAt(null, [{ path: "Shared", level: "comment" }], "view", [], "new"),
    );
    const levels = grantLevels(workspace("view"), narrowed);
    expect(levels.in("")).toBeNull();
    expect(levels.in("Shared")).toBe("comment");
    expect(levels.highest).toBe("comment");
  });

  it("gives no file level when the narrowed reach is too large to store", () => {
    const many = (prefix: string) =>
      Array.from({ length: 60_000 }, (_, index) => ({
        path: `${prefix}${index}`,
        level: "edit" as const,
      }));
    const narrowed = narrowerReach(
      listedAt("edit", many("a"), "edit", [], "old"),
      listedAt("comment", many("b"), "comment", [], "new"),
    );
    expect(narrowed.visibilitySignature).toBe("old-visibility");
    const levels = grantLevels(workspace("comment"), narrowed);
    expect(levels.highest).toBeNull();
    expect(levels.in("a1")).toBeNull();
  });
});
