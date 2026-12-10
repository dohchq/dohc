import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAtomicTextWriter,
  createOrderedWorkspaceTextAccess,
  createWorkspaceOperationScheduler,
  prepareWorkspaceFileRead,
  readWorkspaceText,
  resolveWorkspaceFile,
  withExclusiveWorkspaceOperation,
  type WorkspaceOperationLease,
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

  it("holds file identity across an asynchronous native-path operation", async () => {
    const root = await makeWorkspace();
    const prepared = await prepareWorkspaceFileRead(root, "notes/a.md");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    const operation = prepared.withVerifiedPath(async (absolutePath) => {
      expect(absolutePath).toBe(join(root, "notes", "a.md"));
      started.resolve();
      await finish.promise;
      return "finished";
    });

    await started.promise;
    const replacement = join(root, "notes", "replacement-async.md");
    await writeFile(replacement, "replacement");
    await rm(join(root, "notes", "a.md"));
    await symlink(replacement, join(root, "notes", "a.md"));
    finish.resolve();

    await expect(operation).rejects.toThrow(/file changed/i);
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

  it.each(["EPERM", "EBUSY", "EACCES"])(
    "preserves an external save and removes the temp when the preimage changes during a %s retry",
    async (code) => {
      const root = await makeWorkspace();
      const target = join(root, "notes", "a.md");
      const external = "external save\n";
      const error = Object.assign(new Error("target locked"), { code });
      const replace = vi.fn(async (temp: string, destination: string) => {
        if (replace.mock.calls.length === 1) throw error;
        await rename(temp, destination);
      });
      const wait = vi.fn(async (_milliseconds: number) => {
        await writeFile(target, external);
      });
      const remove = vi.fn(async (temp: string) => rm(temp, { force: true }));
      const readCurrentContentHash = vi.fn(async (path: string) =>
        contentHash(await readFile(path, "utf8")),
      );
      const writer = createAtomicTextWriter({
        now: () => 1_000,
        uniqueId: () => "fixed-id",
        writeFile: async (temp, text) => writeFile(temp, text),
        rename: replace,
        remove,
        readCurrentContentHash,
        wait,
        platform: "win32",
      });

      await expect(writer(target, "local", INITIAL_CONTENT_HASH)).resolves.toEqual({
        status: "conflict",
        currentContentHash: contentHash(external),
      });
      expect(await readFile(target, "utf8")).toBe(external);
      expect(await readdir(dirname(target))).toEqual(["a.md"]);
      expect(replace).toHaveBeenCalledTimes(1);
      expect(wait.mock.calls).toEqual([[8]]);
      expect(readCurrentContentHash).toHaveBeenCalledTimes(2);
      expect(remove).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith(replace.mock.calls[0][0]);
    },
  );

  it("preserves invocation order when aliases resolve to the same target", async () => {
    let releaseOlder!: () => void;
    const olderHeld = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let resolutions = 0;
    const writes: string[] = [];
    const access = createOrderedWorkspaceTextAccess({
      resolveTarget: async (_rootPath, relativePath) => {
        resolutions += 1;
        if (relativePath === "notes/alias.md") await olderHeld;
        return "C:/workspace/notes/a.md";
      },
      readTarget: async () => ({
        text: "",
        truncated: false,
        contentHash: INITIAL_CONTENT_HASH,
      }),
      writeTarget: async (_target, text) => {
        writes.push(text);
        return { status: "written" as const, contentHash: contentHash(text) };
      },
    });

    const older = access.write("C:/workspace", "notes/alias.md", "older", INITIAL_CONTENT_HASH);
    await vi.waitFor(() => expect(resolutions).toBe(1));
    const newer = access.write("C:/workspace", "notes/a.md", "newer", INITIAL_CONTENT_HASH);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolutions).toBe(1);

    releaseOlder();
    await Promise.all([older, newer]);

    expect(writes).toEqual(["older", "newer"]);
  });

  it("rejects a leased target order for the wrong root or after admission ends", async () => {
    const scheduler = createWorkspaceOperationScheduler();
    const access = createOrderedWorkspaceTextAccess({
      resolveTarget: async (rootPath, relativePath) => join(rootPath, relativePath),
      readTarget: async () => ({
        text: "",
        truncated: false,
        contentHash: INITIAL_CONTENT_HASH,
      }),
      writeTarget: async () => ({
        status: "written" as const,
        contentHash: INITIAL_CONTENT_HASH,
      }),
      scheduler,
    });
    let escapedLease!: WorkspaceOperationLease;

    await scheduler.exclusive("C:/workspace", async (_markChanged, lease) => {
      escapedLease = lease;
      await expect(
        access.orderedOnResolvedTargetInLease(
          "C:/other-workspace",
          lease,
          "C:/other-workspace/notes/a.md",
          async () => "wrong-root",
        ),
      ).rejects.toThrow("Workspace operation lease is inactive or belongs to another root.");
      await expect(
        access.orderedOnResolvedTargetInLease(
          "C:/workspace",
          lease,
          "C:/workspace/notes/a.md",
          async () => "ordered",
        ),
      ).resolves.toBe("ordered");
    });

    await expect(
      access.orderedOnResolvedTargetInLease(
        "C:/workspace",
        escapedLease,
        "C:/workspace/notes/a.md",
        async () => "late",
      ),
    ).rejects.toThrow("Workspace operation lease is inactive or belongs to another root.");
  });

  it("rejects a late asset write after a successful folder move without recreating the source", async () => {
    const root = await makeWorkspace();
    let releaseMove!: () => void;
    let markMoveStarted!: () => void;
    const moveHeld = new Promise<void>((resolve) => {
      releaseMove = resolve;
    });
    const moveStarted = new Promise<void>((resolve) => {
      markMoveStarted = resolve;
    });
    const moving = withExclusiveWorkspaceOperation(root, async () => {
      markMoveStarted();
      await moveHeld;
      await rename(join(root, "notes"), join(root, "moved-notes"));
    });
    await moveStarted;

    let assetSettled = false;
    const assetResult = writeWorkspaceAsset(root, "notes/image.png", new Uint8Array([1, 2, 3]))
      .catch((error: unknown) => error)
      .finally(() => {
        assetSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(assetSettled).toBe(false);

    releaseMove();
    await moving;
    await expect(assetResult).resolves.toMatchObject({
      name: "WorkspaceOperationSupersededError",
      message: "A file or folder changed before this write started. Try the action again.",
    });
    await expect(readdir(join(root, "notes"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(root, "moved-notes"))).toEqual(["a.md"]);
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

describe("containment of '..'-prefixed names", () => {
  it("writes an asset into a directory whose NAME starts with '..'", async () => {
    const root = await makeWorkspace();
    await writeWorkspaceAsset(root, "..cache/pixel.png", new Uint8Array([1, 2, 3]));
    expect(
      new Uint8Array(await readFile(join(root, "..cache", "pixel.png"))),
      "..-segment: a bare '..-prefix' isInside refuses this real contained name.",
    ).toEqual(new Uint8Array([1, 2, 3]));
  });
});
