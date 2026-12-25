import { mkdir, readFile, readdir, rename, symlink, truncate, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareWorkspaceFileRead,
  readWorkspaceText,
  resolveWorkspaceDocument,
  resolveWorkspaceFile,
  writeWorkspaceAsset,
  writeWorkspaceText,
} from "./workspaceAssets";
import { createTestScratch } from "./testTemp";

// The asset/text serving path is the renderer's only window into workspace
// bytes, so its negative paths are security boundaries: traversal and symlink
// escapes must be refused, and the size caps must hold (one oversized file
// must never freeze the main process or stream unbounded bytes over IPC).

let onFolderRead: (() => Promise<unknown>) | null = null;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const read = async (...args: Parameters<typeof actual.readdir>) => {
    await onFolderRead?.();
    return actual.readdir(...args);
  };
  return { ...actual, readdir: read };
});

async function makeWorkspace(): Promise<string> {
  const root = join(await createTestScratch("dohc-assets-"), "ws");
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "a.md"), "# A\n");
  return root;
}

function contentHash(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

const INITIAL_CONTENT_HASH = contentHash("# A\n");

afterEach(() => {
  onFolderRead = null;
  vi.restoreAllMocks();
});

describe("resolveWorkspaceFile containment", () => {
  it("resolves an in-workspace path and refuses traversal/absolute/reserved", async () => {
    const root = await makeWorkspace();
    const ok = await resolveWorkspaceFile(root, "notes/a.md");
    expect(ok.normalized).toBe("notes/a.md");
    for (const evil of ["../outside.md", "/etc/passwd", ".dohc/manifest.json", "%2e%2e/x"]) {
      await expect(resolveWorkspaceFile(root, evil)).rejects.toThrow(/Invalid asset path/);
    }
  });

  it("refuses a symlink that points outside the workspace (real-path containment)", async () => {
    const root = await makeWorkspace();
    const outside = await createTestScratch("dohc-assets-outside-");
    await writeFile(join(outside, "secret.txt"), "top secret");
    await symlink(join(outside, "secret.txt"), join(root, "notes", "link.txt"));
    await expect(resolveWorkspaceFile(root, "notes/link.txt")).rejects.toThrow(
      /escapes the workspace/,
    );
    await expect(
      prepareWorkspaceFileRead(root, "notes/link.txt").then((read) => read.readAsset()),
    ).rejects.toThrow(/escapes the workspace/);
    await expect(readWorkspaceText(root, "notes/link.txt")).rejects.toThrow(
      /escapes the workspace/,
    );
  });
  it("keeps every read guard on the text path, which skips the separate existence stat", async () => {
    const root = await makeWorkspace();
    for (const evil of ["../outside.md", "/etc/passwd", ".dohc/manifest.json", "%2e%2e/x"]) {
      await expect(readWorkspaceText(root, evil)).rejects.toThrow(/Invalid asset path/);
    }
    // A missing file still fails as missing, now from the open.
    await expect(readWorkspaceText(root, "notes/missing.md")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readWorkspaceText(root, "absent/dir/missing.md")).rejects.toMatchObject({
      code: "ENOENT",
    });
    // A folder link partway along the path is followed and contained too.
    const outside = await createTestScratch("dohc-assets-outside-dir-");
    await writeFile(join(outside, "secret.md"), "top secret");
    await symlink(outside, join(root, "notes", "elsewhere"), "junction");
    await expect(readWorkspaceText(root, "notes/elsewhere/secret.md")).rejects.toThrow(
      /escapes the workspace/,
    );
    // Many reads of one workspace still resolve and read in order.
    const reads = await Promise.all(
      Array.from({ length: 20 }, () => readWorkspaceText(root, "notes/a.md")),
    );
    expect(new Set(reads.map((read) => read.contentHash))).toEqual(new Set([INITIAL_CONTENT_HASH]));
  });
});

describe("resolveWorkspaceDocument", () => {
  // A save moves the old file away, then puts the new one from beside it in its place.
  it("waits for a save that is replacing a page's file", async () => {
    const root = await makeWorkspace();
    const [page, saved] = ["a.md", ".dohc-write-1.tmp"].map((name) => join(root, "notes", name));
    await rename(page!, saved!);
    let reads = 0;
    onFolderRead = async () => ++reads === 2 && rename(saved!, page!);
    expect(await resolveWorkspaceDocument(root, "notes/a.md", "write")).toBe("notes/a.md");
  });

  it("says a page is missing, and waits for no save that isn't there or never finishes", async () => {
    const root = await makeWorkspace();
    const reads = vi.fn(async () => {});
    onFolderRead = reads;
    // The engine keeps old files in this folder, long after a save.
    await mkdir(join(root, "notes", ".dohc-write-displaced"));
    expect(await resolveWorkspaceDocument(root, "notes/b.md", "read")).toBeNull();
    expect(reads).toHaveBeenCalledOnce();
    await writeFile(join(root, "notes", ".dohc-write-1.tmp"), "# B\n");
    expect(await resolveWorkspaceDocument(root, "notes/b.md", "read")).toBeNull();
  });

  it("never lists a folder it refuses to look in", async () => {
    const root = await makeWorkspace();
    await mkdir(join(root, ".dohc"));
    await symlink(join(root, ".dohc"), join(root, "meta"), "junction");
    const reads = vi.fn(async () => {});
    onFolderRead = reads;
    for (const path of ["meta/a.md", "../a.md"])
      await expect(resolveWorkspaceDocument(root, path, "read")).rejects.toThrow();
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("size caps", () => {
  it("refuses to serve an asset above the 64MB cap (sparse file, no real bytes written)", async () => {
    const root = await makeWorkspace();
    const big = join(root, "notes", "huge.png");
    await writeFile(big, "");
    await truncate(big, 64 * 1024 * 1024 + 1);
    await expect(
      prepareWorkspaceFileRead(root, "notes/huge.png").then((read) => read.readAsset()),
    ).rejects.toThrow(/too large to serve/);
  });

  it("refuses an editor write above the 2MB text cap before touching the file", async () => {
    const root = await makeWorkspace();
    await expect(
      writeWorkspaceText(root, "notes/a.md", "x".repeat(2 * 1024 * 1024 + 1), INITIAL_CONTENT_HASH),
    ).rejects.toThrow(/editor limit/);
    expect(await readFile(join(root, "notes", "a.md"), "utf8")).toBe("# A\n");
  });
});

describe("writeWorkspaceText atomic replacement + optimistic conflicts", () => {
  it("writes atomically and returns the raw UTF-8 hash needed by the next write", async () => {
    const root = await makeWorkspace();
    const before = await readWorkspaceText(root, "notes/a.md");
    expect(before).toEqual({
      text: "# A\n",
      truncated: false,
      contentHash: INITIAL_CONTENT_HASH,
    });
    if (before.truncated) throw new Error("test fixture must be a complete read");

    const edited = "# Café 😀\n";
    const result = await writeWorkspaceText(root, "notes/a.md", edited, before.contentHash);

    expect(result).toEqual({ status: "written", contentHash: contentHash(edited) });
    expect(await readFile(join(root, "notes", "a.md"), "utf8")).toBe(edited);
    const back = await readWorkspaceText(root, "notes/a.md");
    expect(back).toEqual({
      text: edited,
      truncated: false,
      contentHash: contentHash(edited),
    });
  });

  it("returns conflict without renaming when the target changed externally", async () => {
    const root = await makeWorkspace();
    const before = await readWorkspaceText(root, "notes/a.md");
    if (before.truncated) throw new Error("test fixture must be a complete read");
    await writeFile(join(root, "notes", "a.md"), "external\n", "utf8");

    const result = await writeWorkspaceText(root, "notes/a.md", "local\n", before.contentHash);

    expect(result).toEqual({
      status: "conflict",
      currentContentHash: contentHash("external\n"),
    });
    expect(await readFile(join(root, "notes", "a.md"), "utf8")).toBe("external\n");
    expect(await readdir(join(root, "notes"))).toEqual(["a.md"]);
  });
});

describe("writeWorkspaceAsset", () => {
  it("refuses to write through a symlinked ancestor outside the workspace", async () => {
    const root = await makeWorkspace();
    const outside = await createTestScratch("dohc-assets-outside-");
    await symlink(outside, join(root, "notes", "outside"));

    await expect(
      writeWorkspaceAsset(root, "notes/outside/secret.png", new Uint8Array([1])),
    ).rejects.toThrow(/escapes the workspace/);
    expect(await readdir(outside)).toEqual([]);
  });
});
