import { describe, expect, it } from "vitest";
import type { TextFileSnapshot } from "@dohc/workspace-contracts/engine";
import { COMPARE_PAGE_TEXT_BYTE_BUDGET, compareVersionFilesPage } from "./versionCompare";

interface FakeFile {
  path: string;
  status: "added" | "modified" | "deleted";
  binary?: boolean;
  current?: string;
  incoming?: string;
}

function storeOf(files: FakeFile[]) {
  const reads: Array<{ versionId: string; path: string }> = [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const snapshot = (path: string, text: string): TextFileSnapshot => ({
    objectId: `object-${path}`,
    versionId: "irrelevant",
    path,
    text,
    updatedAtMs: 1,
    latestMomentId: `moment-${path}`,
    metadata: { origin: "local-file" },
  });
  return {
    reads,
    compareVersionFilesPage: async (input: { afterPath?: string }) => {
      const entries = files
        .filter((file) => input.afterPath === undefined || file.path > input.afterPath)
        .map((file) => ({
          path: file.path,
          status: file.status,
          ...(file.binary ? { binary: true as const } : {}),
        }));
      return { entries, nextAfterPath: null };
    },
    readTextFile: async (input: { versionId: string; path: string }) => {
      reads.push({ versionId: input.versionId, path: input.path });
      const file = byPath.get(input.path);
      if (!file) return null;
      const text = input.versionId === "main" ? file.current : file.incoming;
      return text === undefined ? null : snapshot(input.path, text);
    },
  };
}

const INPUT = {
  workspaceId: "ws",
  sourceVersionId: "version-1",
  targetVersionId: "main",
} as const;

describe("compareVersionFilesPage", () => {
  it("hydrates the sides each status has, and none it does not", async () => {
    const store = storeOf([
      { path: "a.md", status: "added", incoming: "new\n" },
      { path: "b.md", status: "deleted", current: "old\n" },
      { path: "c.md", status: "modified", current: "left\n", incoming: "right\n" },
      { path: "d.png", status: "modified", binary: true },
    ]);
    const page = await compareVersionFilesPage(store, INPUT);
    expect(page).toEqual({
      files: [
        { path: "a.md", status: "added", incomingText: "new\n" },
        { path: "b.md", status: "deleted", currentText: "old\n" },
        { path: "c.md", status: "modified", currentText: "left\n", incomingText: "right\n" },
        { path: "d.png", status: "modified", binary: true },
      ],
      nextAfterPath: null,
    });
    // An added path never reads the target side, a deleted path never reads
    // the source side, and a binary row reads nothing.
    expect(store.reads).toEqual([
      { versionId: "version-1", path: "a.md" },
      { versionId: "main", path: "b.md" },
      { versionId: "main", path: "c.md" },
      { versionId: "version-1", path: "c.md" },
    ]);
  });

  it("cuts the page after the row that crosses the byte budget", async () => {
    // Three rows of 40 KiB against a 100 KiB budget: the second row crosses
    // 100 KiB at 160 KiB hydrated, so the third row moves to the next page.
    const side = "x".repeat(40 * 1024);
    const store = storeOf([
      { path: "a.md", status: "modified", current: side, incoming: side },
      { path: "b.md", status: "modified", current: side, incoming: side },
      { path: "c.md", status: "modified", current: side, incoming: side },
    ]);
    const page = await compareVersionFilesPage(store, {
      ...INPUT,
      byteBudget: 100 * 1024,
    });
    expect(page.files.map((file) => file.path)).toEqual(["a.md", "b.md"]);
    expect(page.nextAfterPath).toBe("b.md");
    expect(store.reads.filter((read) => read.path === "c.md")).toHaveLength(0);

    const rest = await compareVersionFilesPage(store, {
      ...INPUT,
      byteBudget: 100 * 1024,
      afterPath: page.nextAfterPath!,
    });
    expect(rest.files.map((file) => file.path)).toEqual(["c.md"]);
    expect(rest.nextAfterPath).toBeNull();
  });

  it("always ships at least one row, however large (progress, not rejection)", async () => {
    const huge = "y".repeat(COMPARE_PAGE_TEXT_BYTE_BUDGET * 4);
    const store = storeOf([
      { path: "big.md", status: "modified", current: huge, incoming: huge },
      { path: "next.md", status: "modified", current: "small", incoming: "small" },
    ]);
    const page = await compareVersionFilesPage(store, INPUT);
    expect(page.files.map((file) => file.path)).toEqual(["big.md"]);
    expect(page.files[0]!.currentText).toBe(huge);
    expect(page.nextAfterPath).toBe("big.md");
  });
});
