import * as fsPromises from "node:fs/promises";
import { link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diskSpelling } from "./diskSpelling";
import { createTestScratch } from "./testTemp";
import { forceStoredNameListing } from "../testing/storedNameListing";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));
afterEach(() => vi.restoreAllMocks());

describe("diskSpelling", () => {
  it("refuses another hard link's unrelated leaf when the folder cannot be listed", async () => {
    const root = await createTestScratch("dohc-disk-spelling-");
    await mkdir(join(root, "d"));
    await mkdir(join(root, "e"));
    const file = join(root, "d", "x.md");
    const otherLink = join(root, "e", "y.md");
    await writeFile(file, "shared");
    await link(file, otherLink);
    await writeFile(join(root, "d", "y.md"), "untracked");
    const originalRealpath = fsPromises.realpath.bind(fsPromises);
    const originalReaddir = fsPromises.readdir.bind(fsPromises);
    forceStoredNameListing(join(root, "d"), file);
    vi.spyOn(fsPromises, "realpath").mockImplementation(async (path) =>
      originalRealpath(String(path) === file ? otherLink : path),
    );
    vi.spyOn(fsPromises, "readdir").mockImplementation((path, options) => {
      if (String(path) === join(root, "d"))
        throw Object.assign(new Error("listing denied"), { code: "EACCES" });
      return originalReaddir(path, options);
    });
    await expect(diskSpelling(root, file)).rejects.toThrow("Could not identify the stored name");
  });

  it("returns null when a symlink leaves the root", async () => {
    const root = await createTestScratch("dohc-disk-spelling-");
    const outside = await createTestScratch("dohc-disk-spelling-outside-");
    await writeFile(join(outside, "notes.md"), "outside");
    await symlink(outside, join(root, "escape"), "junction");
    expect(await diskSpelling(root, join(root, "escape", "notes.md"))).toBeNull();
  });

  it("resolves an in-root symlink before reading names", async () => {
    const root = await createTestScratch("dohc-disk-spelling-");
    await mkdir(join(root, "Docs"));
    await writeFile(join(root, "Docs", "notes.md"), "body");
    await symlink(join(root, "Docs"), join(root, "alias"), "junction");
    expect(await diskSpelling(root, join(root, "alias", "notes.md"))).toBe(
      join(await realpath(root), "Docs", "notes.md"),
    );
  });
});
