import { lstat, mkdir, readFile, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareWorkspaceFileRead,
  readWorkspaceText,
  resolveWorkspaceFile,
  writeWorkspaceAsset,
  writeWorkspaceText,
} from "./workspaceAssets";
import { createTestScratch } from "./testTemp";

// The asset/text serving path is the renderer's only window into workspace
// bytes, so its negative paths are security boundaries: traversal and symlink
// escapes must be refused, and the size caps must hold (one oversized file
// must never freeze the main process or stream unbounded bytes over IPC).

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
  it("does not deduplicate an identical attachment through a symlink leaf", async () => {
    const root = await makeWorkspace();
    await mkdir(join(root, "assets"), { recursive: true });
    const target = join(root, "assets", "target.png");
    const alias = join(root, "assets", "pixel.png");
    await writeFile(target, new Uint8Array([1, 2, 3]));
    await symlink(target, alias);

    await expect(
      writeWorkspaceAsset(root, "assets/pixel.png", new Uint8Array([1, 2, 3])),
    ).rejects.toThrow(
      "An image attachment already exists at assets/pixel.png and is not a regular file.",
    );
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3]));
  });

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
