import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every file status and file read a search makes, by the path it names.
const calls = vi.hoisted(() => ({
  lstat: [] as string[],
  stat: [] as string[],
  readFile: [] as string[],
  open: [] as string[],
}));
// Simulate changes between discovering an entry and reading it.
const before = vi.hoisted(() => ({
  open: null as null | ((path: string) => Promise<unknown> | null),
  readdir: null as null | ((path: string) => Promise<void> | void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const recorded =
    <Name extends keyof typeof calls>(name: Name) =>
    (...args: unknown[]) => {
      calls[name].push(String(args[0]));
      return (actual[name] as (...each: unknown[]) => unknown)(...args);
    };
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      await before.readdir?.(String(args[0]));
      return actual.readdir(...args);
    },
    lstat: recorded("lstat"),
    stat: recorded("stat"),
    readFile: recorded("readFile"),
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      calls.open.push(path);
      await before.open?.(path);
      return actual.open(...args);
    },
  };
});

// The threads a search starts.
const threads = vi.hoisted(() => ({
  started: [] as Worker[],
  online: [] as Promise<unknown>[],
  // Whether each stops as soon as it is sent files.
  fail: false,
  sent: 0,
}));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(...args: ConstructorParameters<typeof actual.Worker>) {
        super(...args);
        threads.started.push(this);
        threads.online.push(new Promise((resolve) => this.once("online", resolve)));
      }
      override postMessage(message: unknown) {
        threads.sent += 1;
        if (threads.fail) void this.terminate();
        else super.postMessage(message);
      }
    },
  };
});

import { listWorkspaceFiles, searchWorkspaceFiles, type ToolContext } from "./tools";

let base: string;
let ctx: ToolContext;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "dohc-mcp-search-"));
  ctx = { root: join(base, "ws"), home: join(base, "home") };
  await mkdir(ctx.root, { recursive: true });
  await mkdir(ctx.home, { recursive: true });
});
afterEach(async () => {
  before.open = null;
  before.readdir = null;
  await rm(base, { recursive: true, force: true });
});

const found = async (args: Parameters<typeof searchWorkspaceFiles>[1]) => {
  Object.assign(calls, { lstat: [], stat: [], readFile: [], open: [] });
  const result = await searchWorkspaceFiles(ctx, args);
  if (!result.ok) throw new Error(result.reason);
  return result;
};
// The calls that named something in the workspace, as paths under its root.
const inWorkspace = (paths: string[]) =>
  paths
    .filter((path) => path === ctx.root || path.startsWith(ctx.root + sep))
    .map((path) => relative(ctx.root, path).replaceAll(sep, "/"))
    .sort();

it("refuses an incomplete file list without exposing the absolute folder path", async () => {
  const notes = join(ctx.root, "notes");
  await mkdir(notes);
  await writeFile(join(notes, "plan.txt"), "plan");
  await writeFile(join(ctx.root, "visible.txt"), "visible");
  before.readdir = (path) => {
    if (path === notes) throw Object.assign(new Error(`cannot read ${path}`), { code: "EACCES" });
  };
  const result = await listWorkspaceFiles(ctx);
  expect(result).toEqual({ ok: false, reason: "Cannot list notes (EACCES)." });
});

it("omits a folder removed during a listing and still returns its siblings", async () => {
  const gone = join(ctx.root, "gone");
  await mkdir(gone);
  await writeFile(join(ctx.root, "visible.txt"), "visible");
  before.readdir = async (path) => {
    if (path === gone) await rm(gone, { recursive: true });
  };
  expect(await listWorkspaceFiles(ctx)).toMatchObject({
    ok: true,
    entries: [{ path: "visible.txt", kind: "file" }],
  });
});

describe("dohc_search_files", () => {
  it("keeps empty lines and bare carriage returns in zero-width regex matches", async () => {
    await writeFile(join(ctx.root, "lines.txt"), "a\r\r\n\n");
    const result = await found({ mode: "content", query: "(?:)", regex: true });
    expect(result.matches).toMatchObject([
      { line: 1, column: 1, preview: "a\r" },
      { line: 1, column: 2, preview: "a\r" },
      { line: 1, column: 3, preview: "a\r" },
      { line: 2, column: 1, preview: "" },
      { line: 3, column: 1, preview: "" },
    ]);
  });

  it("counts columns within each line and keeps a bare carriage return at EOF", async () => {
    await writeFile(join(ctx.root, "lines.txt"), "😀É\r\n\néé\r");
    const result = await found({ mode: "content", query: "é", maxResults: 2 });
    expect(result.matches).toMatchObject([
      { line: 1, column: 3, preview: "😀É" },
      { line: 3, column: 1, preview: "éé\r" },
    ]);
    expect(result.limitHit).toBe(true);
  });

  it("finds files by name from their directory entries, reading the status of folders only", async () => {
    for (const folder of ["notes", "notes/deep", "plans"]) {
      await mkdir(join(ctx.root, folder), { recursive: true });
      for (let index = 0; index < 20; index += 1)
        await writeFile(join(ctx.root, folder, `page-${index}.md`), "text");
    }
    await writeFile(join(ctx.root, "notes", ".env"), "TOKEN=page-7");
    await writeFile(join(base, "outside-page-7.md"), "outside");
    // A link to a file and a link to a folder, each with a name that matches.
    await symlink(join(base, "outside-page-7.md"), join(ctx.root, "notes", "link-page-7.md"));
    await symlink(join(ctx.root, "plans"), join(ctx.root, "notes", "page-7-folder"));

    const result = await found({ query: "page-7", mode: "path" });

    expect(result.matches.map((match) => match.path).sort()).toEqual([
      "notes/deep/page-7.md",
      "notes/page-7.md",
      "plans/page-7.md",
    ]);
    expect(result.matches[0]).toMatchObject({ type: "path", mediaType: "text/markdown" });
    // The root and its three folders. No file's status or contents.
    expect(inWorkspace(calls.lstat)).toEqual(["", "notes", "notes/deep", "plans"]);
    expect(inWorkspace([...calls.stat, ...calls.readFile, ...calls.open])).toEqual([]);

    const secret = await found({ query: ".env", mode: "path" });
    expect(secret.matches).toEqual([]);
    expect(secret.skipped).toEqual([
      { path: "notes/.env", reason: "protected file (secret contents are never searched)" },
    ]);
  });

  it("never reads a protected file, a link's target or a file outside the shared canvas", async () => {
    const folder = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
    await mkdir(join(ctx.root, folder));
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside", "away.md"), "needle");
    for (const name of ["Plan.md", "other.md", ".env"])
      await writeFile(join(ctx.root, folder, name), "needle");
    await symlink(join(base, "outside"), join(ctx.root, folder, "linked"), "junction");
    if (process.platform !== "win32")
      await symlink(join(base, "outside", "away.md"), join(ctx.root, folder, "link.md"));

    const own = await found({ query: "needle", mode: "content" });
    expect(own.matches.map((match) => match.path).sort()).toEqual(
      [`${folder}/Plan.md`, `${folder}/other.md`].sort(),
    );
    expect(own.skipped).toEqual([
      { path: `${folder}/.env`, reason: "protected file (secret contents are never searched)" },
    ]);
    expect(inWorkspace(calls.open)).toEqual([`${folder}/Plan.md`, `${folder}/other.md`]);

    await writeFile(
      join(ctx.home, "dohc-workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            rootPath: ctx.root.replaceAll("\\", "/"),
            workspaceId: "ws",
            shareView: {
              shareId: "received",
              grantedSelector: { paths: [folder], access: "view", versionId: null },
            },
          },
        ],
      }),
    );
    ctx = {
      ...ctx,
      shareAccess: "view",
      agentId: "helper",
      request: async () => ({ paths: [`${folder}/Plan.md`, `${folder}/.env`] }),
    };
    const shared = await found({ query: "needle", mode: "content" });
    expect(shared.matches.map((match) => match.path)).toEqual([`${folder}/Plan.md`]);
    expect(inWorkspace(calls.open)).toEqual([`${folder}/Plan.md`]);
  });

  describe("with more files than it reads by itself", () => {
    const folders = ["a", "b", "c", "d"];
    const perFolder = 200;
    const write = (name: string, text: string) => writeFile(join(ctx.root, name), text);
    beforeEach(async () => {
      Object.assign(threads, { started: [], online: [], fail: false, sent: 0 });
      for (const folder of folders) {
        await mkdir(join(ctx.root, folder));
        await Promise.all(
          Array.from({ length: perFolder }, (_, index) =>
            write(`${folder}/page-${index}.md`, `first\r\n${"é".repeat(300)} Needle ${index}`),
          ),
        );
      }
      // Once other threads start, this one waits until they all run.
      before.open = () => (calls.open.length > 256 ? Promise.all(threads.online) : null);
    });
    // A thread that has ended has no ID.
    const expectNoneLeft = () =>
      expect(threads.started.filter((thread) => thread.threadId !== -1)).toEqual([]);
    afterEach(expectNoneLeft);

    it("finds the same matches and skips as a search of each folder", async () => {
      const odd = {
        "photo.jpg": "needle",
        "large.md": "needle".repeat(4000),
        "zeros.txt": "needle\0",
        "late.txt": `needle ${"x".repeat(9000)}\0`,
        "long.md": `${"x\n".repeat(9000)}needle`,
        "none.md": "nothing here",
        "empty.md": "",
        "many.md": "needle needle\n\nNEEDLE",
        ".env": "needle",
      };
      for (const folder of folders) {
        for (const [name, text] of Object.entries(odd)) await write(`${folder}/${name}`, text);
        await symlink(base, join(ctx.root, folder, "link"), "junction");
      }

      for (const query of [
        { query: "needle" },
        { query: "n(?=eedle)", regex: true },
        { query: "Needle", caseSensitive: true },
        { query: "a" },
      ]) {
        const args = { maxResults: 1000, maxFileBytes: 20_000, ...query };
        const each = [];
        for (const path of await readdir(ctx.root)) each.push(await found({ ...args, path }));
        expect(threads.started).toEqual([]);
        const all = await found(args);
        expect(threads.sent).toBeGreaterThan(0);
        // The other threads read most of the files.
        expect(calls.open.length).toBeLessThan((folders.length * perFolder) / 2);
        expectNoneLeft();
        Object.assign(threads, { started: [], online: [], sent: 0 });
        expect(all.matches).toEqual(each.flatMap((one) => one.matches).slice(0, 1000));
        if (!all.limitHit) expect(all.skipped).toEqual(each.flatMap((one) => one.skipped));
        expect(all.skipped.length).toBeGreaterThan(0);
      }
    }, 60_000);

    it("reads the files itself when other threads stop", async () => {
      threads.fail = true;
      const result = await found({ query: "needle", mode: "content", maxResults: 1000 });
      expect(threads.started.length).toBeGreaterThan(0);
      expect(result.matchCount).toBe(folders.length * perFolder);
    }, 60_000);
  });
});
