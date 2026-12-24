import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertSeparateDestination,
  copySourceFiles,
  readCopySource,
  WorkspaceCopyStoppedError,
} from "./copyWorkspaceFiles";
import { createTestScratch } from "./testTemp";

let scratch: string;
let from: string;
let to: string;

async function put(root: string, path: string, text: string | Uint8Array) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

beforeEach(async () => {
  scratch = await createTestScratch("dohc-copy-workspace-");
  from = join(scratch, "old");
  to = join(scratch, "new");
  await mkdir(from);
  await mkdir(to);
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const automation = (id: string, enabled: boolean) => `  - id: ${id}
    name: ${id}
    enabled: ${enabled}
    when:
      schedule: day
      at: '09:00'
      timezone: UTC
    do:
      - post: Hi
        group: Team
`;

describe("readCopySource", () => {
  it("takes the person's files and says what stays behind", async () => {
    await put(from, "notes/a.md", "# A\n");
    await put(from, "photo.bin", new Uint8Array([0, 255, 13, 10]));
    await put(from, ".env", "KEY=1\n");
    await put(from, "drafts/skip.md", "no\n");
    await put(from, ".dohc/files.toml", '[[rule]]\npath = "drafts/**"\ntracked = false\n');
    await put(from, ".dohc/manifest.json", "{}\n");
    await put(from, "shared-with-me/friend/theirs.md", "theirs\n");
    await put(from, "node_modules/pkg/index.js", "x\n");
    await put(from, "team/.DOHC-access", "x\n");
    await put(from, "canvas-0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11/canvas.dohc.json", "{}\n");
    await put(from, "canvas-0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11/kept.md", "kept\n");
    await put(from, "Tasks/automations.yaml", `version: 1\nautomations:\n${automation("a", true)}`);
    await put(from, "Tasks/dataset.json", "{}\n");
    await put(from, "Tasks/page.html", "<p>\n");

    const source = await readCopySource(from, { leave: new Set(["Tasks/dataset.json"]) });

    expect(source.files.map((file) => file.path).sort()).toEqual([
      "Tasks/page.html",
      "canvas-0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11/kept.md",
      "notes/a.md",
      "photo.bin",
    ]);
    expect(source.canvases).toEqual([
      "canvas-0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11/canvas.dohc.json",
    ]);
    expect(source.automations).toEqual(["Tasks/automations.yaml"]);
    expect(source.leftOut.secrets).toEqual([".env"]);
    expect(source.leftOut.untracked).toEqual(["drafts/skip.md"]);
    expect(source.leftOut.ignoredFolders).toEqual(["node_modules"]);
    expect(source.leftOut.folderRules).toEqual(["team/.DOHC-access"]);
  });

  it("stops when a policy file can't be read, because every file would look allowed", async () => {
    await put(from, ".env.md", "x\n");
    await put(from, ".dohc/files.toml", "not toml [[[\n");
    await expect(readCopySource(from, { leave: new Set() })).rejects.toThrow(/files\.toml/u);
  });

  it("stops at a folder it can't list instead of leaving it out quietly", async () => {
    await put(from, "locked/a.md", "x\n");
    await expect(
      readCopySource(from, {
        leave: new Set(),
        readFolder: async (path) => {
          throw Object.assign(new Error("denied"), { code: "EACCES", path });
        },
      }),
    ).rejects.toBeInstanceOf(WorkspaceCopyStoppedError);
  });

  it("names a link and never follows it", async () => {
    await put(scratch, "outside/private.md", "private\n");
    await symlink(join(scratch, "outside"), join(from, "link"), "junction");
    const source = await readCopySource(from, { leave: new Set() });
    expect(source.files).toEqual([]);
    expect(source.leftOut.links).toEqual(["link"]);
  });
});

describe("copySourceFiles", () => {
  it("copies bytes, policy files and empty folders, and leaves the old folder as it was", async () => {
    const bytes = new Uint8Array([0, 255, 13, 10]);
    await put(from, "deep/er/photo.bin", bytes);
    await put(from, ".dohc/files.toml", '[[rule]]\npath = "drafts/**"\ntracked = false\n');
    await mkdir(join(from, "empty"));
    const source = await readCopySource(from, { leave: new Set() });

    const copied = await copySourceFiles(from, to, source);
    await copied.assertUnchanged();

    expect(new Uint8Array(await readFile(join(to, "deep/er/photo.bin")))).toEqual(bytes);
    expect(await readFile(join(to, ".dohc/files.toml"), "utf8")).toContain("drafts/**");
    expect((await lstat(join(to, "empty"))).isDirectory()).toBe(true);
    expect(new Uint8Array(await readFile(join(from, "deep/er/photo.bin")))).toEqual(bytes);
  });

  it("never replaces a file already in the new folder", async () => {
    await put(from, "a.md", "old\n");
    await put(to, "a.md", "someone else's\n");
    const source = await readCopySource(from, { leave: new Set() });
    await expect(copySourceFiles(from, to, source)).rejects.toThrow(/a\.md/u);
    expect(await readFile(join(to, "a.md"), "utf8")).toBe("someone else's\n");
  });

  it("stops on a new file before the copy is listed", async () => {
    await put(from, "a.md", "first\n");
    const source = await readCopySource(from, { leave: new Set() });
    const copied = await copySourceFiles(from, to, source);
    await put(from, "b.md", "new\n");
    await expect(copied.assertUnchanged()).rejects.toThrow(/b\.md/u);
  });
});

describe("assertSeparateDestination", () => {
  it("refuses a place another workspace could sync or share", async () => {
    await put(scratch, "other/.dohc/manifest.json", "{}\n");
    await mkdir(join(scratch, "other/sub"));
    await expect(assertSeparateDestination(join(from, "copy"), [from])).rejects.toThrow();
    await expect(assertSeparateDestination(from, [from])).rejects.toThrow();
    await expect(assertSeparateDestination(scratch, [from])).rejects.toThrow();
    // dohc doesn't list this one, and its folder still says it is a workspace.
    await expect(assertSeparateDestination(join(scratch, "other/sub/copy"), [])).rejects.toThrow();
    await symlink(from, join(scratch, "alias"), "junction");
    await expect(
      assertSeparateDestination(join(scratch, "alias", "copy"), [from]),
    ).rejects.toThrow();
  });
});
