import { describe, expect, it } from "vitest";
import type { FileRow, FolderInput } from "./path-tree";
import {
  applyPendingTreeMoves,
  pendingTreeChangeSettled,
  projectTreePath,
  type AnsweredTreeChange,
  type PendingTreeChange,
  type PendingTreeMove,
} from "./file-tree-optimistic";

const files: FileRow[] = [
  { path: "inbox/note.md", kind: "file" },
  { path: "projects/alpha/spec.md", kind: "file" },
];

const folders: FolderInput[] = ["inbox", "projects/alpha"];

describe("optimistic file tree moves", () => {
  it("projects a pending file move into the rendered file rows", () => {
    const pending: PendingTreeMove[] = [
      {
        id: "move-1",
        kind: "file",
        fromPath: "inbox/note.md",
        toPath: "projects/alpha/note.md",
      },
    ];

    const projected = applyPendingTreeMoves(files, folders, pending);

    expect(projected.files.map((file) => file.path)).toEqual([
      "projects/alpha/note.md",
      "projects/alpha/spec.md",
    ]);
    expect(projectTreePath("inbox/note.md", pending)).toBe("projects/alpha/note.md");
  });

  it("projects a pending folder move across nested files and folders", () => {
    const pending: PendingTreeMove[] = [
      {
        id: "move-1",
        kind: "folder",
        fromPath: "projects/alpha",
        toPath: "archive/alpha",
      },
    ];

    const projected = applyPendingTreeMoves(files, folders, pending);

    expect(projected.files.map((file) => file.path)).toEqual([
      "inbox/note.md",
      "archive/alpha/spec.md",
    ]);
    expect(projected.folders).toEqual(["inbox", "archive/alpha"]);
    expect(projectTreePath("projects/alpha/spec.md", pending)).toBe("archive/alpha/spec.md");
  });

  it("settles an answered change with its listing or a later one, never an earlier one", () => {
    const deleted: AnsweredTreeChange = {
      id: "delete-1",
      kind: "delete-file",
      path: "inbox/note.md",
      listing: 4,
    };

    expect(pendingTreeChangeSettled(deleted, 3)).toBe(false);
    expect(pendingTreeChangeSettled(deleted, 4)).toBe(true);
    expect(pendingTreeChangeSettled(deleted, 5)).toBe(true);
  });

  it("projects pending deletes and clears active paths inside them", () => {
    const pending: PendingTreeChange[] = [
      { id: "delete-folder", kind: "delete-folder", path: "projects/alpha" },
    ];

    const projected = applyPendingTreeMoves(files, folders, pending);

    expect(projected.files.map((file) => file.path)).toEqual(["inbox/note.md"]);
    expect(projected.folders).toEqual(["inbox"]);
    expect(projectTreePath("projects/alpha/spec.md", pending)).toBeNull();
  });
});
