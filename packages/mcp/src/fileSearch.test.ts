import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every file status and file read a search makes, by the path it names.
const calls = vi.hoisted(() => ({
  lstat: [] as string[],
  stat: [] as string[],
  readFile: [] as string[],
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
  await rm(base, { recursive: true, force: true });
});

const found = async (args: Parameters<typeof searchWorkspaceFiles>[1]) => {
  Object.assign(calls, { lstat: [], stat: [], readFile: [] });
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
    expect(inWorkspace([...calls.stat, ...calls.readFile])).toEqual([]);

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
    expect(inWorkspace([...calls.stat, ...calls.readFile])).toEqual(["small.md"]);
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
});
