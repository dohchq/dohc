import { appendFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
// The bytes read from each opened file, by its name.
const bytesRead = vi.hoisted(() => new Map<string, number>());
// Set to run before a file opens, after the search has its size.
const before = vi.hoisted(() => ({
  open: null as null | ((path: string) => Promise<unknown> | null),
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
    lstat: recorded("lstat"),
    stat: recorded("stat"),
    readFile: recorded("readFile"),
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      calls.open.push(path);
      await before.open?.(path);
      const file = await actual.open(...args);
      const read = file.read.bind(file) as (...each: unknown[]) => Promise<{ bytesRead: number }>;
      return Object.assign(file, {
        read: async (...each: unknown[]) => {
          const result = await read(...each);
          const name = path.split(/[\\/]/).at(-1)!;
          bytesRead.set(name, (bytesRead.get(name) ?? 0) + result.bytesRead);
          return result;
        },
      });
    },
  };
});

// The threads a search starts, and how many the system lets it have.
const threads = vi.hoisted(() => ({
  started: [] as Worker[],
  online: [] as Promise<unknown>[],
  most: Infinity,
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
        if (threads.started.length >= threads.most) throw new Error("no more threads");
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

import { searchWorkspaceFiles, type ToolContext } from "./tools";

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
  await rm(base, { recursive: true, force: true });
});

const found = async (args: Parameters<typeof searchWorkspaceFiles>[1]) => {
  Object.assign(calls, { lstat: [], stat: [], readFile: [], open: [] });
  bytesRead.clear();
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

describe("dohc_search_files", () => {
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

  it("reads each file's size once for a content search and skips a file over the limit", async () => {
    await writeFile(join(ctx.root, "small.md"), "needle here");
    await writeFile(join(ctx.root, "large.md"), `needle ${"x".repeat(64)}`);

    const result = await found({ query: "needle", mode: "both", maxFileBytes: 32 });

    expect(result.matches).toEqual([
      expect.objectContaining({ type: "content", path: "small.md", line: 1, column: 1 }),
    ]);
    expect(result.skipped).toEqual([
      { path: "large.md", reason: "file exceeds maxFileBytes (71)" },
    ]);
    expect(inWorkspace(calls.lstat)).toEqual(["", "large.md", "small.md"]);
    expect(inWorkspace([...calls.stat, ...calls.readFile, ...calls.open])).toEqual(["small.md"]);
  });

  it.each([
    ["a fixed string", { query: "AB" }],
    ["a regex", { query: "a(?=b)", regex: true }],
    ["a regex that matches nothing", { query: "x*", regex: true }],
  ])("stops at maxResults on one long line for %s", async (_name, query) => {
    await writeFile(join(ctx.root, "line.txt"), "ab".repeat(200_000));
    // Each further match on the line is one more scan for the query.
    const indexOf = vi.spyOn(String.prototype, "indexOf");
    const exec = vi.spyOn(RegExp.prototype, "exec");

    const result = await found({ ...query, mode: "content", maxResults: 3 });
    const scans =
      indexOf.mock.calls.filter(([needle]) => needle === query.query.toLowerCase()).length +
      exec.mock.contexts.filter((regex) => regex instanceof RegExp && regex.source === query.query)
        .length;
    indexOf.mockRestore();
    exec.mockRestore();
    // The line holds 200,000 matches. A search that found them all would scan as many times.
    expect(scans).toBeGreaterThan(0);
    expect(scans).toBeLessThan(10);

    expect(result.limitHit).toBe(true);
    expect(result.matches.map((match) => match.type === "content" && match.column)).toEqual(
      "x*" === query.query ? [1, 2, 3] : [1, 3, 5],
    );
    expect(result.matches[2]).toMatchObject({ path: "line.txt", line: 1 });
  });

  it("skips a file its type rules out without reading it", async () => {
    const binary = "binary or unsupported text encoding";
    for (const name of ["photo.jpg", "talk.m4a", "paper.pdf", "data.sqlite", "data.sqlite-wal"])
      await writeFile(join(ctx.root, name), "needle");
    await writeFile(join(ctx.root, "large.png"), "needle".repeat(20));
    await writeFile(join(ctx.root, "zeros.txt"), "needle\0");
    await writeFile(join(ctx.root, "note.md"), "needle");

    const result = await found({ query: "needle", maxFileBytes: 64 });

    expect(result.matches.map((match) => match.path)).toEqual(["note.md"]);
    expect(Object.fromEntries(result.skipped.map((skip) => [skip.path, skip.reason]))).toEqual({
      "photo.jpg": binary,
      "talk.m4a": binary,
      "paper.pdf": binary,
      "data.sqlite": binary,
      "data.sqlite-wal": binary,
      "large.png": "file exceeds maxFileBytes (120)",
      "zeros.txt": binary,
    });
    expect(result.skippedCount).toBe(7);
    // Only a file that may hold text is read.
    expect(inWorkspace(calls.open)).toEqual(["note.md", "zeros.txt"]);
    // A name still matches.
    expect((await found({ query: "photo" })).matches).toEqual([
      { type: "path", path: "photo.jpg", mediaType: "image/jpeg", preview: "photo.jpg" },
    ]);
  });

  it("reads the start of a binary file its name doesn't give away, and no more", async () => {
    for (const name of ["clip.mp4", "photo.heic"])
      await writeFile(
        join(ctx.root, name),
        Buffer.concat([Buffer.alloc(8), Buffer.alloc(1e6, "x")]),
      );
    await writeFile(join(ctx.root, "late.txt"), `needle ${"x".repeat(20_000)}\0`);
    await writeFile(join(ctx.root, "long.txt"), `${"x".repeat(20_000)} needle`);

    const result = await found({ query: "needle", mode: "content" });

    expect(result.matches).toEqual([
      expect.objectContaining({ path: "long.txt", line: 1, column: 20_002 }),
    ]);
    expect(result.skipped.map((skip) => skip.path).sort()).toEqual([
      "clip.mp4",
      "late.txt",
      "photo.heic",
    ]);
    expect(bytesRead.get("clip.mp4")).toBe(8192);
    expect(bytesRead.get("photo.heic")).toBe(8192);
  });

  it("reads a growing file no further than its checked size, and goes on past one that fails", async () => {
    for (const name of ["bad.txt", "log.txt", "note.txt"])
      await writeFile(join(ctx.root, name), "needle\n");
    before.open = async (path) => {
      if (path.endsWith("bad.txt")) throw new Error("no access");
      if (path.endsWith("log.txt")) await appendFile(path, "needle\n".repeat(1000));
    };

    const result = await found({ query: "needle", mode: "content", maxFileBytes: 64 });

    expect(result.matches.map((match) => match.path).sort()).toEqual(["log.txt", "note.txt"]);
    expect(bytesRead.get("log.txt")).toBe(7);
    expect(result.skipped).toEqual([{ path: "bad.txt", reason: "no access" }]);
  });

  it("reads 16 files together, returns matches in folder order and stops near the last one", async () => {
    await Promise.all(
      Array.from({ length: 60 }, (_, index) =>
        writeFile(join(ctx.root, `page-${index}.md`), "needle"),
      ),
    );
    const order = await readdir(ctx.root);
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    before.open = (path) => (path.endsWith(order[0]!) ? first : null);

    const search = found({ query: "needle", mode: "content", maxResults: 3 });
    try {
      // Every read but the first finishes, and none of them makes room for more.
      await vi.waitFor(() => expect(bytesRead.size).toBe(15), { timeout: 10_000 });
      expect(inWorkspace(calls.open)).toHaveLength(16);
    } finally {
      release();
    }

    const result = await search;
    expect(result.matches.map((match) => match.path)).toEqual(order.slice(0, 3));
    expect(result.limitHit).toBe(true);
    // Two more took the places of the two files searched before the last match.
    expect(inWorkspace(calls.open)).toHaveLength(18);
  });

  it("counts folders in how far it walks past its last match", async () => {
    for (let index = 0; index < 60; index += 1)
      await mkdir(join(ctx.root, `folder-${index}`, "empty"), { recursive: true });
    for (let index = 0; index < 60; index += 1)
      await writeFile(join(ctx.root, `folder-${index}`, "a.md"), "needle");

    await found({ query: "needle", mode: "content", maxResults: 1 });

    // At most the root, a folder and its empty folder, the matching file, and 15 entries after it.
    expect(inWorkspace(calls.lstat).length).toBeLessThanOrEqual(19);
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

  it("lists the first 100 skipped files and counts them all", async () => {
    await Promise.all(
      Array.from({ length: 130 }, (_, index) =>
        writeFile(join(ctx.root, `photo-${index}.jpg`), "x"),
      ),
    );
    const order = await readdir(ctx.root);

    const result = await found({ query: "needle", mode: "content" });

    expect(result.skipped.map((skip) => skip.path)).toEqual(order.slice(0, 100));
    expect(result.skippedCount).toBe(130);
  });

  describe("with more files than it reads by itself", () => {
    const folders = ["a", "b", "c", "d"];
    const perFolder = 200;
    const write = (name: string, text: string) => writeFile(join(ctx.root, name), text);
    beforeEach(async () => {
      Object.assign(threads, { started: [], online: [], most: Infinity, fail: false, sent: 0 });
      for (const folder of folders) {
        await mkdir(join(ctx.root, folder));
        await Promise.all(
          Array.from({ length: perFolder }, (_, index) =>
            write(`${folder}/page-${index}.md`, `first\r\n${"é".repeat(300)} Needle ${index}`),
          ),
        );
      }
      // Once other threads start, this one waits until they all run.
      before.open = () =>
        calls.open.length > 256 && threads.most === Infinity ? Promise.all(threads.online) : null;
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

    // This pattern never finishes on the text written below.
    it.each<[string, (path: string) => Parameters<typeof found>[0]]>([
      [
        "the file after a text match",
        () => ({ query: "Needle|^(a+)+$", mode: "content", maxResults: 600 }),
      ],
      ["the file after a path match", () => ({ query: "page-|^(a+)+$", maxResults: 600 })],
      ["a file whose path matches", (path) => ({ query: `^${path}$|^(a+)+$`, maxResults: 1 })],
    ])(
      "stops at maxResults without searching the text of %s",
      async (_, query) => {
        const names = await found({ query: "page-", mode: "path", maxResults: 1000 });
        const slow = names.matches[600]!.path;
        await write(slow, `${"a".repeat(60)}!`);

        const args = query(slow);
        const result = await found({ ...args, regex: true });

        expect(threads.sent).toBeGreaterThan(0);
        expect(result.limitHit).toBe(true);
        expect(result.matchCount).toBe(args.maxResults);
      },
      60_000,
    );

    it.each([
      ["stop", { fail: true }],
      ["can't all start", { most: 1 }],
    ])(
      "reads the files itself when other threads %s",
      async (_, trouble) => {
        Object.assign(threads, trouble);
        const result = await found({ query: "needle", mode: "content", maxResults: 1000 });
        expect(threads.started.length).toBeGreaterThan(0);
        expect(result.matchCount).toBe(folders.length * perFolder);
      },
      60_000,
    );
  });
});
