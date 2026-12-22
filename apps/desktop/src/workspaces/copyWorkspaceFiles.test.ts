import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertSeparateDestination,
  automationsSwitchedOff,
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
const has = (root: string, path: string) =>
  lstat(join(root, path)).then(
    () => true,
    () => false,
  );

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

  it("keeps a policy file apart from a file of the same name in the workspace", async () => {
    await put(from, "files.toml", "mine\n");
    await put(from, ".dohc/files.toml", '[[rule]]\npath = "drafts/**"\ntracked = false\n');
    const copied = await copySourceFiles(
      from,
      to,
      await readCopySource(from, { leave: new Set() }),
    );
    await copied.assertUnchanged();
    expect(await readFile(join(to, "files.toml"), "utf8")).toBe("mine\n");
  });

  it("starts no more files once one fails", async () => {
    const names = Array.from({ length: 200 }, (_, n) => `${String(n).padStart(3, "0")}.md`);
    for (const name of names) await put(from, name, "x\n");
    await put(to, names[0]!, "someone else's\n");
    const source = await readCopySource(from, { leave: new Set() });
    await expect(copySourceFiles(from, to, source)).rejects.toThrow(/000\.md/u);
    expect(await has(to, names.at(-1)!)).toBe(false);
  });

  it("never replaces a file already in the new folder", async () => {
    await put(from, "a.md", "old\n");
    await put(to, "a.md", "someone else's\n");
    const source = await readCopySource(from, { leave: new Set() });
    await expect(copySourceFiles(from, to, source)).rejects.toThrow(/a\.md/u);
    expect(await readFile(join(to, "a.md"), "utf8")).toBe("someone else's\n");
  });

  it.each([
    ["a changed file", () => put(from, "a.md", "newer\n"), /a\.md/u],
    ["a new file", () => put(from, "b.md", "new\n"), /b\.md/u],
    ["a removed file", () => rm(join(from, "a.md")), /a\.md/u],
    [
      "a changed policy",
      () => put(from, ".dohc/files.toml", '[[rule]]\npath = "x/**"\ntracked = false\n'),
      /files\.toml/u,
    ],
    ["a changed canvas", () => put(from, `${canvas}/canvas.dohc.json`, "{ }\n"), /canvas/u],
  ])("stops on %s before the copy is listed", async (_name, change, named) => {
    await put(from, "a.md", "first\n");
    await put(from, `${canvas}/canvas.dohc.json`, "{}\n");
    const source = await readCopySource(from, { leave: new Set() });
    const copied = await copySourceFiles(from, to, source);
    await change();
    await expect(copied.assertUnchanged()).rejects.toThrow(named);
  });

  it("stops between files when cancelled", async () => {
    await put(from, "a.md", "first\n");
    const source = await readCopySource(from, { leave: new Set() });
    const cancel = new AbortController();
    cancel.abort(new Error("cancelled"));
    await expect(copySourceFiles(from, to, source, { signal: cancel.signal })).rejects.toThrow(
      "cancelled",
    );
    expect(await has(to, "a.md")).toBe(false);
  });
});

const canvas = "canvas-0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11";

describe("automationsSwitchedOff", () => {
  it("switches every automation off", () => {
    const text = automationsSwitchedOff(
      `version: 1\nautomations:\n${automation("one", true)}${automation("two", false)}`,
    );
    const parsed = parseAutomationsFile(text!);
    expect(parsed.status === "read" && parsed.entries).toEqual([
      expect.objectContaining({
        status: "valid",
        automation: expect.objectContaining({ enabled: false }),
      }),
      expect.objectContaining({
        status: "valid",
        automation: expect.objectContaining({ enabled: false }),
      }),
    ]);
  });

  it.each([
    [
      "a broken entry beside a working one",
      `version: 1\nautomations:\n${automation("one", true)}  - id: broken\n    enabled: true\n`,
    ],
    [
      "a key written twice",
      `version: 1\nautomations:\n${automation("one", false).replace("    enabled: false\n", "    enabled: false\n    enabled: true\n")}`,
    ],
    ["text that isn't an automation file", "enabled: ["],
  ])("leaves the file behind for %s", (_name, text) => {
    expect(automationsSwitchedOff(text)).toBeNull();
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

  it("allows a new folder beside the old one, and ignores a listed folder that is gone", async () => {
    await expect(
      assertSeparateDestination(join(scratch, "old copy"), [from, join(scratch, "gone")]),
    ).resolves.toBeUndefined();
  });
});
