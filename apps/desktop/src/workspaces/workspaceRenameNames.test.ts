import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { moveWorkspacePathByHand } from "./workspaceFileMoves";
import { createFile, createFolder, normalizeWorkspaceMovePaths } from "./workspaceFiles";

describe.skipIf(process.platform !== "win32")("Windows tree naming", () => {
  it.each(["a:b.md", "CON.md"])("refuses %s at create and move sinks", async (name) => {
    const rootPath = await createTestScratch("rename-names-");
    expect(() => normalizeWorkspaceMovePaths("source.md", name)).toThrow();
    await expect(createFile(rootPath, name, "")).rejects.toThrow();
    await expect(createFolder(rootPath, name)).rejects.toThrow();
  });
});

it.skipIf(process.platform !== "win32")(
  "refuses a path beyond the engine limit before falling back to a disk-only move",
  async () => {
    const rootPath = await createTestScratch("rename-names-");
    await writeFile(join(rootPath, "source.md"), "keep this");
    const toPath = `${"folder/".repeat(150)}target.md`;
    const beginFileRename = vi.fn();
    const operation = { workspace: { workspaceId: "names", rootPath }, assertCurrent: vi.fn() };
    await expect(
      moveWorkspacePathByHand(
        operation,
        { fromPath: "source.md", toPath },
        { kind: "human", humanId: "local:test" },
        {
          capture: { beginFileRename, changePathsAs: vi.fn() },
          requestId: "names",
          markDeleted: vi.fn(),
          trashItem: vi.fn(),
        },
      ),
    ).rejects.toThrow("This path is too long for dohc. Shorten the name or use fewer folders.");
    expect(beginFileRename).not.toHaveBeenCalled();
    expect(await readFile(join(rootPath, "source.md"), "utf8")).toBe("keep this");
  },
);
