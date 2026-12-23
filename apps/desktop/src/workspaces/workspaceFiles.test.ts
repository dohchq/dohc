import { existsSync, type Stats } from "node:fs";
import {
  mkdir,
  rm,
  appendFile,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  truncate,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectZipEntries,
  copyIntoWorkspace,
  createFile,
  deletePath,
  importDroppedPaths,
  listFiles,
  movePath,
  screenDroppedPaths,
  screenPickedPaths,
} from "./workspaceFiles";
import { SHARED_WITH_ME_FOLDER } from "./createWorkspaceFolder";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";
import { datalessCandidates, withICloudCheck } from "../testing/iCloudCheck";

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-files-");
});

const fsHooks: {
  lstatResult?: (path: string, stats: Stats) => void;
  beforeOpen?: (path: string) => Promise<void>;
  opened?: (path: string, handle: FileHandle) => FileHandle;
  afterMkdir?: (path: string) => Promise<void>;
  beforeReaddir?: (path: string) => void;
} = {};
afterEach(() => {
  delete fsHooks.lstatResult;
  delete fsHooks.beforeOpen;
  delete fsHooks.opened;
  delete fsHooks.afterMkdir;
  delete fsHooks.beforeReaddir;
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (async (
      path: Parameters<typeof actual.lstat>[0],
      options?: Parameters<typeof actual.lstat>[1],
    ) => {
      const stats = await actual.lstat(path, options);
      if (!options?.bigint) fsHooks.lstatResult?.(String(path), stats as Stats);
      return stats;
    }) as typeof actual.lstat,
    open: (async (...args: Parameters<typeof actual.open>) => {
      await fsHooks.beforeOpen?.(String(args[0]));
      const handle = await actual.open(...args);
      return fsHooks.opened?.(String(args[0]), handle) ?? handle;
    }) as typeof actual.open,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      fsHooks.beforeReaddir?.(String(args[0]));
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      const made = await actual.mkdir(...args);
      await fsHooks.afterMkdir?.(String(args[0]));
      return made;
    }) as typeof actual.mkdir,
  };
});

const rejectingTrash = async () => {
  throw new Error("g_file_trash: Unable to find or create trash directory");
};

it("gives a file too large to sync its full size before its bytes arrive", async () => {
  const stage = await createTestScratch("large-copy-");
  const source = join(stage, "film.mp4");
  await writeFile(source, "film");
  const bytes = 11 * 1024 * 1024;
  await truncate(source, bytes);
  const sizes: number[] = [];
  fsHooks.opened = (path, handle) => {
    if (path !== source) return handle;
    const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<never>;
    return Object.assign(handle, {
      read: async (...args: unknown[]) => {
        const [name] = (await readdir(root)).toSorted((a, b) => b.length - a.length);
        sizes.push((await stat(join(root, name!))).size);
        return await read(...args);
      },
    });
  };
  await expect(copyIntoWorkspace(root, [source])).resolves.toMatchObject({
    imported: ["film.mp4"],
  });
  await expect(importDroppedPaths(root, [source], [])).resolves.toMatchObject({
    imported: ["film (2).mp4"],
  });
  expect(sizes.length).toBeGreaterThan(20);
  expect(new Set(sizes)).toEqual(new Set([bytes]));
  const original = await readFile(source);
  for (const name of ["film.mp4", "film (2).mp4"])
    expect((await readFile(join(root, name))).equals(original)).toBe(true);
});

it("copies a dropped file as it was when the copy started", async () => {
  const source = join(await createTestScratch("growing-copy-"), "film.mp4");
  await writeFile(source, "started");
  fsHooks.opened = (path, handle) => {
    if (path !== source) return handle;
    const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<never>;
    return Object.assign(handle, {
      read: async (...args: unknown[]) => {
        await appendFile(source, " and grew");
        return await read(...args);
      },
    });
  };
  await importDroppedPaths(root, [source], []);
  expect(await readFile(join(root, "film.mp4"), "utf8")).toBe("started");
});

describe("createFile", () => {
  it("never overwrites an existing file", async () => {
    await writeFile(join(root, "keep.md"), "original");
    await createFile(root, "keep.md", "");
    expect(await readFile(join(root, "keep.md"), "utf8")).toBe("original");
  });

  it("refuses to write through a symlinked directory that escapes the workspace", async () => {
    const outside = await createTestScratch("dohc-outside-");
    await symlink(outside, join(root, "link"), "dir");
    await expect(createFile(root, "link/evil.md", "")).rejects.toThrow(/escapes the workspace/);
    expect(existsSync(join(outside, "evil.md"))).toBe(false);
  });
});

describe("listFiles", () => {
  it("does not follow symlinks (file or directory) out of the workspace", async () => {
    const outside = await createTestScratch("dohc-outside-");
    await writeFile(join(outside, "secret.md"), "leak");
    await mkdir(join(outside, "sub"), { recursive: true });
    await writeFile(join(outside, "sub", "deep.md"), "leak");
    await writeFile(join(root, "real.md"), "");
    await symlink(join(outside, "secret.md"), join(root, "link.md"), "file");
    await symlink(outside, join(root, "linkdir"), "dir");
    const result = await listFiles(root);
    expect(result.files).toEqual([{ path: "real.md", kind: "file" }]);
    expect(result.folders).toEqual([]);
  });
});

describe("movePath", () => {
  it("refuses a symlink source and a symlinked-ancestor escape", async () => {
    const outside = await createTestScratch("dohc-outside-");
    await writeFile(join(outside, "real.md"), "outside");
    await symlink(join(outside, "real.md"), join(root, "link.md"), "file");
    await expect(movePath(root, "link.md", "stolen.md")).rejects.toThrow(/symlink/);
    // Source under a symlinked dir: the parent's realpath escapes the root.
    await symlink(outside, join(root, "linkdir"), "dir");
    await expect(movePath(root, "linkdir/real.md", "stolen.md")).rejects.toThrow(
      /escapes the workspace/,
    );
    // Destination under a symlinked dir: existingAncestor escapes the root.
    await writeFile(join(root, "mine.md"), "");
    await expect(movePath(root, "mine.md", "linkdir/mine.md")).rejects.toThrow(
      /escapes the workspace/,
    );
    expect(existsSync(join(outside, "mine.md"))).toBe(false);
  });
});

describe("deletePath", () => {
  // The engine's open of the workspace prepared `.dohc/local`, where the
  // workspace trash is.
  const workspace = () => ({ workspaceId: "delete-path", rootPath: root });
  beforeEach(() => openedLocalState(workspace()));

  it("refuses a symlinked .dohc/local/trash — fallback never relocates outside the workspace", async () => {
    // The resolveWorkspaceMetadataDir threat two levels deeper: a real
    // .dohc/local carrying `trash -> <outside>`. mkdir no-ops on the existing
    // symlink-to-dir, so only the post-mkdir lstat check can catch it.
    const outside = await createTestScratch("dohc-attacker-");
    await symlink(outside, join(root, ".dohc", "local", "trash"), "dir");
    await writeFile(join(root, "secret-notes.md"), "private");
    await expect(deletePath(workspace(), "secret-notes.md", rejectingTrash)).rejects.toThrow(
      /A link is at \.dohc\/local\/trash, which must be a real folder/,
    );
    expect(await readFile(join(root, "secret-notes.md"), "utf8")).toBe("private");
    expect(await readdir(outside)).toEqual([]);
  });

  // A local sparse file has a size and no blocks, as a file only in iCloud
  // Drive does. Its dataless flag is clear, so it moves like any other.

  // With Optimize Mac Storage, iCloud Drive can leave a file's bytes only in
  // iCloud. Moved into .dohc/local, which iCloud Drive skips, they could be
  // lost. A sparse file is the candidate, and the flags it reports decide.
  describe("a file only in iCloud Drive", () => {
    const sparse = async (path: string) => {
      await writeFile(join(root, path), "");
      await truncate(join(root, path), 4096);
    };
    const evicted = async () => {
      await sparse("evicted.md");
      await mkdir(join(root, "folder", "inner"), { recursive: true });
      await writeFile(join(root, "folder", "kept.md"), "here");
      await sparse("folder/inner/evicted.md");
    };
    const untouched = async () => {
      expect((await stat(join(root, "evicted.md"))).size).toBe(4096);
      expect(await readFile(join(root, "folder", "kept.md"), "utf8")).toBe("here");
      expect(await readdir(join(root, ".dohc", "local", "trash"))).toEqual([]);
    };

    it.skipIf(process.platform === "win32")(
      "moves nothing into the workspace trash when its dataless flag is set",
      async () => {
        await evicted();
        await withICloudCheck(datalessCandidates, async () => {
          await expect(deletePath(workspace(), "evicted.md", rejectingTrash)).rejects.toThrow(
            "dohc did not move evicted.md to the workspace trash because it is only in iCloud Drive. Download it, then try again.",
          );
          await expect(deletePath(workspace(), "folder", rejectingTrash)).rejects.toThrow(
            "dohc did not move folder to the workspace trash because some of it is only in iCloud Drive. Download it, then try again.",
          );
          await untouched();
          // An empty file has no bytes to lose, and the system trash takes the rest.
          await writeFile(join(root, "empty.md"), "");
          expect(await deletePath(workspace(), "empty.md", rejectingTrash)).toEqual({
            trashed: false,
          });
          const system: string[] = [];
          expect(
            await deletePath(workspace(), "folder", async (path) => {
              system.push(path);
            }),
          ).toEqual({ trashed: true });
          expect(system).toEqual([join(await realpath(root), "folder")]);
        });
      },
    );
  });

  it("trashes a symlink as the LINK, never following it to harm the target", async () => {
    // The finding: realpath-ing a symlink target meant deleting a link trashed
    // whatever it pointed at. lstat-first trashes the LINK itself; the external
    // target is untouched. (The tree never lists symlinks, so this only fires
    // via a direct/forged IPC — but it must never delete an outside file.)
    const outside = await createTestScratch("dohc-outside-");
    await writeFile(join(outside, "victim.md"), "keep");
    await symlink(join(outside, "victim.md"), join(root, "link.md"), "file");
    const result = await deletePath(workspace(), "link.md", rejectingTrash);
    expect(result).toEqual({ trashed: false });
    expect(existsSync(join(root, "link.md"))).toBe(false);
    expect(await readFile(join(outside, "victim.md"), "utf8")).toBe("keep");
    const trashNames = await readdir(join(root, ".dohc", "local", "trash"));
    expect(trashNames).toHaveLength(1);
    expect(trashNames[0]).toMatch(/link\.md$/);
  });
});

describe("collectZipEntries", () => {
  it("exports the workspace excluding ignored segments and symlinks", async () => {
    await mkdir(join(root, ".dohc"), { recursive: true });
    await writeFile(join(root, ".dohc", "manifest.json"), "{}");
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "index"), "internal");
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(join(root, "notes", "node_modules"), { recursive: true });
    await writeFile(join(root, "notes", "node_modules", "cache.js"), "internal");
    await writeFile(join(root, "notes", "a.md"), "alpha");
    await writeFile(join(root, ".dohc-write-export.tmp"), "internal");
    await writeFile(join(root, "b.md"), "beta");
    const outside = await createTestScratch("dohc-outside-");
    await writeFile(join(outside, "secret.md"), "leak");
    await symlink(join(outside, "secret.md"), join(root, "leak.md"), "file");

    const { entries } = await collectZipEntries(root);
    expect(entries.map((entry) => entry.path).sort()).toEqual(["b.md", "notes/a.md"]);
    const byPath = new Map(
      entries.map((entry) => [entry.path, Buffer.from(entry.data).toString("utf8")]),
    );
    expect(byPath.get("b.md")).toBe("beta");
    expect(byPath.get("notes/a.md")).toBe("alpha");
  });

  it("keeps secrets out of MOUNTED-share exports too (read-aware floor)", async () => {
    await mkdir(join(root, SHARED_WITH_ME_FOLDER, "alex"), { recursive: true });
    await writeFile(join(root, SHARED_WITH_ME_FOLDER, "alex", "brief.md"), "fine");
    await writeFile(join(root, SHARED_WITH_ME_FOLDER, "alex", ".env"), "API_KEY=x");
    const { entries } = await collectZipEntries(root, `${SHARED_WITH_ME_FOLDER}/alex`);
    expect(entries.map((entry) => entry.path)).toEqual(["alex/brief.md"]);
    await expect(collectZipEntries(root, `${SHARED_WITH_ME_FOLDER}/alex/.env`)).rejects.toThrow(
      /Secret files never leave the workspace/,
    );
  });
});

describe("copyIntoWorkspace", () => {
  it("refuses a symlinked ANCESTOR in the target folder", async () => {
    const outside = await createTestScratch("dohc-import-");
    await writeFile(join(outside, "receipt.png"), "png-bytes");
    // link -> shared-with-me resolves inside the workspace, so realpath
    // containment alone would pass while the copy lands in reserved space.
    await mkdir(join(root, SHARED_WITH_ME_FOLDER, "alex"), { recursive: true });
    await symlink(join(root, SHARED_WITH_ME_FOLDER), join(root, "link"), "dir");
    await expect(
      copyIntoWorkspace(root, [join(outside, "receipt.png")], "link/alex"),
    ).rejects.toThrow(/not a workspace folder/);
    expect(existsSync(join(root, SHARED_WITH_ME_FOLDER, "alex", "receipt.png"))).toBe(false);
  });
});

describe("screenPickedPaths", () => {
  it("leaves a picked file inside any .dohc folder out of the import, also through a link", async () => {
    const work = join(root, "Other");
    const kept = join(work, ".dohc", "local", "protected-copies");
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, "copy.json"), '{"text":"SECRET"}');
    const link = join(root, "alias");
    await symlink(kept, link, "junction");
    await writeFile(join(root, "plain.md"), "plain");
    const target = join(root, "target");
    await mkdir(target);

    const picked = await screenPickedPaths([
      join(kept, "copy.json"),
      join(link, "copy.json"),
      join(root, "plain.md"),
    ]);
    expect(picked.usable).toEqual([join(root, "plain.md")]);
    const outcome = await copyIntoWorkspace(target, picked.usable, undefined, picked.skips);

    expect(outcome).toEqual({
      imported: ["plain.md"],
      skipped: 2,
      skippedSources: [
        { path: "copy.json", reason: "workspace-data" },
        { path: "copy.json", reason: "workspace-data" },
      ],
    });
    expect(existsSync(join(target, "copy.json"))).toBe(false);
  });
});

describe("importDroppedPaths", () => {
  it("refuses a symlink pointing at a secret outside the workspace (exfil vector)", async () => {
    // A compromised renderer forging droppedPaths could plant a symlink to a
    // secret and rely on realpath-then-isFile to copy the SECRET's bytes into
    // the (possibly cloud-synced) workspace. lstat-ing the original source
    // refuses the link before it ever resolves to the target.
    const secrets = await createTestScratch("dohc-secrets-");
    await writeFile(join(secrets, "id_rsa"), "PRIVATE KEY");
    const stage = await createTestScratch("dohc-stage-");
    await symlink(join(secrets, "id_rsa"), join(stage, "innocent.txt"), "file");
    const outcome = await importDroppedPaths(root, [join(stage, "innocent.txt")], [root]);
    expect(outcome).toEqual({
      imported: [],
      skipped: 1,
      skippedSources: [{ path: "innocent.txt", reason: "link" }],
    });
    expect(existsSync(join(root, "innocent.txt"))).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  // Another process that can write the dropped folder, but not read the
  // secret, swaps what the screen saw for a link before the copy.
  it.each(["file", "folder"] as const)(
    "never copies a %s swapped for a link after the screen",
    async (swapped) => {
      const outside = await createTestScratch("dohc-drop-");
      const secrets = await createTestScratch("dohc-secrets-");
      await writeFile(join(secrets, "a.md"), "SECRET");
      const trip = join(outside, "Trip");
      await mkdir(join(trip, "notes"), { recursive: true });
      await writeFile(join(trip, "notes", "a.md"), "notes");

      const screened = await screenDroppedPaths([trip], [root], "");
      if (swapped === "file") {
        await rm(join(trip, "notes", "a.md"));
        await symlink(join(secrets, "a.md"), join(trip, "notes", "a.md"), "file");
      } else {
        await rm(join(trip, "notes"), { recursive: true });
        await symlink(secrets, join(trip, "notes"), "dir");
      }
      const outcome = await copyIntoWorkspace(root, screened.usable);
      expect(outcome.imported).toEqual([]);
      expect(outcome.stop).toMatchObject({
        file: swapped === "file" ? "Trip/notes/a.md" : "Trip/notes",
        refusal: "changed",
      });
      expect(existsSync(join(root, "Trip", "notes", "a.md"))).toBe(false);
    },
  );
});
