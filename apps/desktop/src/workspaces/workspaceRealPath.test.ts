import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { collectZipEntries, createFile, deletePath, movePath } from "./workspaceFiles";
import { resolveWorkspaceFile } from "./workspaceAssets";
import { importToDatabase } from "./workspaceDatabase";
import { createDefaultDiskWriter } from "./workspaceEngineCapture";
import { startStaticDirectoryPreview } from "../security/staticDirectoryPreview";
import { createTestScratch } from "./testTemp";

// One fact, tested per surface: a guard that reads a path as spelled proves
// only that it stays inside the workspace root. A symlink planted inside the
// workspace passes that proof, so `meta -> .dohc` names the workspace's own
// control plane under an ordinary name. Every surface below must decide on
// the resolved path.
//
// Each test here plants that alias, drives the real entry point, and asserts
// both the refusal and the disk. Reverting the resolved-path decision at any
// one site turns exactly one of these red.
//

let root: string;

const SETTINGS = '{"engine":"on"}';

beforeEach(async () => {
  root = await createTestScratch("dohc-real-path-");
  await mkdir(join(root, ".dohc"), { recursive: true });
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, ".dohc", "settings.json"), SETTINGS);
  await symlink(join(root, ".dohc"), join(root, "meta"), "dir");
});

const rejectingTrash = async () => {
  throw new Error("g_file_trash: no trash directory");
};

describe("workspaceFiles through an in-workspace alias", () => {
  it("createFile refuses a write that lands in .dohc", async () => {
    await expect(createFile(root, "meta/evil.md", "")).rejects.toThrow(
      /File path leads to a reserved area: meta\/evil\.md leads to \.dohc\/evil\.md/,
    );
    expect(existsSync(join(root, ".dohc", "evil.md"))).toBe(false);
  });

  it("deletePath refuses to trash workspace state", async () => {
    await expect(
      deletePath(
        { workspaceId: "real-path", rootPath: root },
        "meta/settings.json",
        rejectingTrash,
      ),
    ).rejects.toThrow(/Delete path leads to a reserved area/);
    expect(await readFile(join(root, ".dohc", "settings.json"), "utf8")).toBe(SETTINGS);
  });

  it("collectZipEntries refuses to export a secret an ordinary name points at", async () => {
    // The floor is decided on both spellings: the archive would carry the
    // secret's bytes under the link's innocent name.
    await writeFile(join(root, ".env"), "TOKEN=hunter2");
    await symlink(join(root, ".env"), join(root, "notes.md"));
    await expect(collectZipEntries(root, "notes.md")).rejects.toThrow(
      /Secret files never leave the workspace/,
    );
  });

  // Both ends of a move are entries, so both keep the name as spelled under a
  // resolved parent. Resolving the destination instead would answer with the
  // existing file's casing on a case-insensitive filesystem, and the rename
  // would become a no-op that silently loses the user's capitalization.
  it("renames through a benign alias without losing the destination spelling", async () => {
    await symlink(join(root, "notes"), join(root, "inbox"), "dir");
    await writeFile(join(root, "notes", "readme.md"), "body");
    expect(await movePath(root, "inbox/readme.md", "inbox/plan.md")).toBe("inbox/plan.md");
    expect(await readFile(join(root, "notes", "plan.md"), "utf8")).toBe("body");
    expect(existsSync(join(root, "notes", "readme.md"))).toBe(false);
  });

  it("refuses a write that lands in the shared-with-me projection", async () => {
    await mkdir(join(root, "shared-with-me", "alex"), { recursive: true });
    await symlink(join(root, "shared-with-me"), join(root, "mine"), "dir");
    await expect(createFile(root, "mine/alex/note.md", "")).rejects.toThrow(
      /File path leads to a reserved area/,
    );
    expect(existsSync(join(root, "shared-with-me", "alex", "note.md"))).toBe(false);
  });
});

describe("workspaceAssets through an in-workspace alias", () => {
  it("resolveWorkspaceFile refuses a read that lands in .dohc", async () => {
    await expect(resolveWorkspaceFile(root, "meta/settings.json", "read")).rejects.toThrow(
      /Asset path leads to a reserved area/,
    );
  });
});

describe("workspaceDatabase through an in-workspace alias", () => {
  it("refuses to materialize an imported database inside .dohc", async () => {
    await writeFile(join(root, "notes", "rows.csv"), "id,name\n1,a\n");
    await expect(
      importToDatabase(
        root,
        { path: "notes/rows.csv", body: "id,name\n1,a\n" },
        "meta/rows.sqlite",
        "rows",
      ),
    ).rejects.toThrow(/Database path leads to a reserved area/);
    expect(existsSync(join(root, ".dohc", "rows.sqlite"))).toBe(false);
  });
});

describe("the static directory preview through an in-workspace alias", () => {
  it("never serves .dohc bytes through an alias directory inside the served root", async () => {
    // The served root IS the workspace root, so the alias target stays inside
    // the served tree and containment answers "yes".
    await writeFile(join(root, "index.html"), "<h1>page</h1>");
    const preview = await startStaticDirectoryPreview(root, {
      containmentRoot: root,
      entry: "index.html",
      entryLabel: "panel entry",
    });
    try {
      const denied = await fetch(new URL("/meta/settings.json", preview.url));
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain("engine");
      await expect(fetch(preview.url).then((res) => res.text())).resolves.toContain("page");
    } finally {
      await preview.stop();
    }
  });
});

describe("engine disk writer through an in-workspace alias", () => {
  it("refuses engine text and deletes that land in .dohc", async () => {
    const writer = createDefaultDiskWriter(root);
    await expect(writer.writeTextFile(join(root, "meta", "owned.md"), "engine")).rejects.toThrow(
      /Engine write path leads to a reserved area/,
    );
    expect(existsSync(join(root, ".dohc", "owned.md"))).toBe(false);
    await expect(writer.deletePath(join(root, "meta", "settings.json"))).rejects.toThrow(
      /Engine delete path leads to a reserved area/,
    );
    expect(await readFile(join(root, ".dohc", "settings.json"), "utf8")).toBe(SETTINGS);
  });

  // The writer now mkdirs, checks, and writes on the resolution the guard
  // judged rather than re-walking the spelling. That narrowing is not what
  // these pin — a benign alias lands in the same place either way, and opening
  // the window needs a concurrent swap.
  //
  // What they DO pin is `resolvedAbsolute` itself, which six call sites now
  // act on: the resolved parent is where the bytes land, and a still-absent
  // parent chain under it is created correctly.
  it("writes through a benign alias directory at its canonical location", async () => {
    await symlink(join(root, "notes"), join(root, "inbox"), "dir");
    const writer = createDefaultDiskWriter(root);
    await writer.writeTextFile(join(root, "inbox", "owned.md"), "engine text");
    expect(await readFile(join(root, "notes", "owned.md"), "utf8")).toBe("engine text");
  });
});
