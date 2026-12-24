import { mkdir, open, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { listFilePaths, listFiles, listFolder } from "./workspaceFiles";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: vi.fn(fs.open),
    readdir: vi.fn(fs.readdir),
    stat: vi.fn(fs.stat),
  };
});

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-scoped-listing-");
  for (const path of [
    "root.md",
    "notes/a.md",
    "notes/z.mdx",
    "notes/wallet.sqlite",
    "notes/deep/b.markdown",
    "notes/deep/deeper/c.md",
    "notes-other/d.md",
    "other/e.md",
    "[notes]/literal.md",
    ".dohc/hidden.md",
    "notes/node_modules/hidden.md",
  ]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "---\nicon: 🚀\n---\n# Page\n");
  }
  await mkdir(join(root, "notes/empty"));
  vi.clearAllMocks();
});

describe("scoped file listings", () => {
  it("answers a lookup while a walk's reads are all waiting", async () => {
    for (let index = 0; index < 8; index += 1) {
      await writeFile(join(root, `busy-${index}.md`), "# Busy\n");
      await mkdir(join(root, `busy-${index}`));
    }
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let waiting = 0;
    const holdBusy = (mocked: {
      getMockImplementation(): unknown;
      mockImplementation(fn: never): unknown;
    }) => {
      const read = mocked.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
      mocked.mockImplementation((async (...args: unknown[]) => {
        if (String(args[0]).includes("busy-")) {
          waiting += 1;
          await released;
        }
        return read(...args);
      }) as never);
    };
    holdBusy(vi.mocked(open));
    holdBusy(vi.mocked(readdir));
    try {
      const walk = listFiles(root);
      await vi.waitFor(() => expect(waiting).toBe(16));
      let found: unknown;
      void listFiles(root, { paths: ["notes/deep/deeper/c.md"] }).then(
        ({ files }) => (found = files),
      );
      await vi.waitFor(() =>
        expect(found).toEqual([{ path: "notes/deep/deeper/c.md", kind: "file", icon: "🚀" }]),
      );
      release();
      expect((await walk).files.length).toBeGreaterThan(8);
    } finally {
      release();
      vi.mocked(open).mockReset();
      vi.mocked(readdir).mockReset();
    }
  });

  it.each([
    { path: ".", recursive: true },
    { path: "notes", recursive: false },
    { path: ".dohc", recursive: true },
  ])("matches the complete listing filtered by the scope rules: %j", async (scope) => {
    const paths = await listFilePaths(root, scope);
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    const complete = await listFiles(root, { includeContentIdentity: true });
    const matches = (path: string) => {
      if (scope.path !== "." && path !== scope.path && !path.startsWith(`${scope.path}/`)) {
        return false;
      }
      const remainder = scope.path === "." ? path : path.slice(scope.path.length + 1);
      return scope.recursive || !remainder.includes("/");
    };
    const scoped = await listFiles(root, { ...scope, includeContentIdentity: true });
    expect(scoped).toEqual({
      files: complete.files.filter((file) => matches(file.path)),
      folders: complete.folders.filter(matches),
    });
    expect(paths).toEqual(scoped.files.map((file) => file.path));
  });

  it("names what is directly in a folder without reading any file or other folder", async () => {
    const listed = await listFolder(root, "notes");
    expect(listed.files.map((file) => file.path)).toEqual([
      "notes/a.md",
      "notes/wallet.sqlite",
      "notes/z.mdx",
    ]);
    expect(listed.folders).toEqual(["notes", "notes/deep", "notes/empty"]);
    expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).toEqual([
      root,
      join(root, "notes"),
    ]);
    vi.mocked(readdir).mockClear();
    const top = await listFolder(root, ".");
    expect(top.files.map((file) => file.path)).toEqual(["root.md"]);
    expect(top.folders).toEqual(["[notes]", "notes", "notes-other", "other"]);
    expect(readdir).toHaveBeenCalledOnce();
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(await listFolder(root, "../outside")).toEqual({ files: [], folders: [] });
  });

  it("reads only ancestors and direct file metadata for a shallow folder request", async () => {
    const listed = await listFiles(root, {
      path: "notes",
      recursive: false,
      includeContentIdentity: true,
    });
    expect(listed.files.map((file) => file.path)).toEqual([
      "notes/a.md",
      "notes/wallet.sqlite",
      "notes/z.mdx",
    ]);
    expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).toEqual([
      root,
      join(root, "notes"),
    ]);
    expect(
      vi
        .mocked(stat)
        .mock.calls.map(([path]) => path)
        .sort(),
    ).toEqual([join(root, "notes/a.md"), join(root, "notes/z.mdx")].sort());
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).toEqual([join(root, "notes/a.md")]);
  });

  it("does not descend through a requested file or directory symlink", async () => {
    const outside = await createTestScratch("dohc-scoped-outside-");
    await writeFile(join(outside, "secret.md"), "---\nicon: 🔒\n---\n");
    await symlink(outside, join(root, "linked"), "dir");
    await symlink(join(outside, "secret.md"), join(root, "linked.md"), "file");
    for (const path of ["linked", "linked/secret.md", "linked.md"]) {
      vi.clearAllMocks();
      expect(await listFiles(root, { path })).toEqual({ files: [], folders: [] });
      expect(readdir).toHaveBeenCalledTimes(1);
      expect(stat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
  });
});
