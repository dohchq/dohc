import { lstat, mkdir, open, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { listFiles } from "./workspaceFiles";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: vi.fn(fs.lstat),
    open: vi.fn(fs.open),
    readdir: vi.fn(fs.readdir),
    readFile: vi.fn(fs.readFile),
    stat: vi.fn(fs.stat),
  };
});

let root: string;

function expectNoFileRead() {
  for (const read of [open, readFile, stat, lstat]) expect(read).not.toHaveBeenCalled();
}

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
  it.each([
    { path: ".", recursive: true },
    { path: "notes", recursive: false },
    { path: ".dohc", recursive: true },
  ])("matches the complete listing filtered by the scope rules: %j", async (scope) => {
    const complete = await listFiles(root);
    const matches = (path: string) => {
      if (scope.path !== "." && path !== scope.path && !path.startsWith(`${scope.path}/`)) {
        return false;
      }
      const remainder = scope.path === "." ? path : path.slice(scope.path.length + 1);
      return scope.recursive || !remainder.includes("/");
    };
    const scoped = await listFiles(root, scope);
    expect(scoped).toEqual({
      files: complete.files.filter((file) => matches(file.path)),
      folders: complete.folders.filter(matches),
    });
  });

  it("names every file without opening or checking one", async () => {
    // A page, a Collection's schema and a table's views each had an icon to read.
    const id = "11111111-1111-4111-8111-111111111111";
    const views = `collection-views/${id}/${id}.json`;
    await mkdir(dirname(join(root, views)), { recursive: true });
    await writeFile(join(root, views), JSON.stringify({ formatVersion: 1, icon: "🚀" }));
    await writeFile(join(root, "notes/collection.yaml"), "icon: 🚀\n");
    vi.clearAllMocks();

    const listed = await listFiles(root);
    expect(listed.files).toEqual(
      expect.arrayContaining([
        { path: "root.md", kind: "file" },
        { path: "notes/collection.yaml", kind: "file" },
        { path: views, kind: "file" },
      ]),
    );
    await listFiles(root, { paths: ["notes/a.md"] });
    expectNoFileRead();
  });

  it("reads only a shallow folder request's own folder and those above it", async () => {
    const listed = await listFiles(root, { path: "notes", recursive: false });
    expect(listed.files.map((file) => file.path)).toEqual([
      "notes/a.md",
      "notes/wallet.sqlite",
      "notes/z.mdx",
    ]);
    expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).toEqual([
      root,
      join(root, "notes"),
    ]);
    expectNoFileRead();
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
      expectNoFileRead();
    }
  });
});
