import { rgPath } from "@vscode/ripgrep";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildRipgrepArgs,
  createSearchRegistry,
  parseRipgrepLine,
  startRipgrepSearch,
  toSearchEntries,
  type SearchBatch,
} from "./workspaceSearch";
import { createTestScratch } from "./testTemp";

describe("toSearchEntries secret floor backstop", () => {
  it("drops matches on secret-classified paths even if globs were out-voted", () => {
    for (const path of [
      ".env",
      "config/prod.env",
      "apps/site/.ENV",
      "secrets%2eenv",
      ".env.local",
      "config/.ENV.Production",
    ]) {
      const data = parseRipgrepLine(matchEvent({ path, lineText: "API_KEY=super-secret\n" }));
      expect(data, path).not.toBeNull();
      expect(toSearchEntries(data ?? {}), path).toEqual([]);
    }
    for (const path of ["environment.md", ".env.example", "config/.ENV.Template", ".env.sample"]) {
      const ordinary = parseRipgrepLine(matchEvent({ path, lineText: "hello needle world\n" }));
      expect(toSearchEntries(ordinary ?? {}), path).toHaveLength(1);
    }
  });
});

function matchEvent(overrides: { path: string; lineText: string }): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: overrides.path },
      lines: { text: overrides.lineText },
      line_number: 3,
      absolute_offset: 0,
      submatches: [{ match: { text: "x" }, start: 6, end: 12 }],
    },
  });
}

describe("startRipgrepSearch (real rg)", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  async function makeRoot(): Promise<string> {
    const root = await createTestScratch("dohc-search-");
    roots.push(root);
    return root;
  }

  function runSearch(
    root: string,
    request: Parameters<typeof buildRipgrepArgs>[0],
    allowPath?: (path: string) => boolean,
  ): Promise<SearchBatch[]> {
    return new Promise((resolve) => {
      const batches: SearchBatch[] = [];
      startRipgrepSearch({
        rgPath,
        realRoot: root,
        searchId: "test-1",
        request,
        allowPath,
        onBatch: (batch) => {
          batches.push(batch);
          if (batch.done) resolve(batches);
        },
      });
    });
  }

  it("distinguishes an unavailable search tool from a search with no matches", async () => {
    const realRoot = await makeRoot();
    for (const binary of [rgPath, join(realRoot, "missing-rg")]) {
      const batches: SearchBatch[] = [];
      const handle = startRipgrepSearch({
        realRoot,
        rgPath: binary,
        searchId: "missing",
        request: { query: "needle" },
        onBatch: (batch) => batches.push(batch),
      });
      await handle.settled;
      expect(batches).toHaveLength(1);
      expect(batches[0]?.done).toBe(true);
      expect(Boolean(batches[0]?.notice)).toBe(binary !== rgPath);
    }
  });

  it("finds matches, excludes .dohc/.git/node_modules content, ignores symlinks", async () => {
    const root = await makeRoot();
    await mkdir(join(root, ".dohc"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await writeFile(join(root, "notes", "real.md"), "alpha sentinelvalue omega\n");
    await writeFile(join(root, ".hidden.md"), "dotfile sentinelvalue\n");
    await writeFile(join(root, ".dohc", "planted.md"), "sentinelvalue inside dohc\n");
    await writeFile(join(root, ".git", "planted.md"), "sentinelvalue inside git\n");
    await writeFile(join(root, "node_modules", "pkg", "planted.js"), "sentinelvalue\n");
    const outside = await createTestScratch("dohc-search-outside-");
    roots.push(outside);
    await writeFile(join(outside, "secret.md"), "sentinelvalue outside\n");
    await symlink(outside, join(root, "escape"));

    const batches = await runSearch(root, { query: "sentinelvalue" });
    const entries = batches.flatMap((b) => b.entries);
    const paths = entries.map((e) => e.path).sort();
    expect(paths).toEqual([".hidden.md", "notes/real.md"]);
    expect(batches.at(-1)).toMatchObject({ done: true, limitHit: false });
    const real = entries.find((e) => e.path === "notes/real.md")!;
    expect(real.line).toBe(1);
    expect(real.preview.slice(real.matchStart, real.matchEnd)).toBe("sentinelvalue");
  });

  it("include globs can never re-include .git/.dohc/node_modules content", async () => {
    const root = await makeRoot();
    await mkdir(join(root, ".dohc"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(root, "config"), "plantedsecret in a real file named config\n");
    await writeFile(join(root, "real.md"), "plantedsecret in markdown\n");
    await writeFile(join(root, ".git", "config"), "url = https://x:plantedsecret@host/r.git\n");
    await writeFile(join(root, ".dohc", "state.json"), '{"token":"plantedsecret"}\n');
    await writeFile(join(root, "node_modules", "pkg", "i.js"), "// plantedsecret\n");

    for (const includeGlob of ["**/.git/**", "*", "**/*", "config", undefined]) {
      const batches = await runSearch(root, { query: "plantedsecret", includeGlob });
      const paths = batches.flatMap((b) => b.entries).map((e) => e.path);
      expect(
        paths.filter((p) => /(^|\/)(\.git|\.dohc|node_modules)(\/|$)/.test(p)),
        `includeGlob=${String(includeGlob)} must not surface reserved segments`,
      ).toEqual([]);
    }
    const md = await runSearch(root, { query: "plantedsecret", includeGlob: "*.md" });
    expect(md.flatMap((b) => b.entries).map((e) => e.path)).toEqual(["real.md"]);
    const named = await runSearch(root, { query: "plantedsecret", includeGlob: "config" });
    expect(named.flatMap((b) => b.entries).map((e) => e.path)).toEqual(["config"]);
    const excluded = await runSearch(root, {
      query: "plantedsecret",
      excludeGlob: "*.md",
    });
    expect(excluded.flatMap((b) => b.entries).map((e) => e.path)).toEqual(["config"]);
  });
});

describe("createSearchRegistry", () => {
  it("applies a path allowance through the registry and local runner", async () => {
    const registry = createSearchRegistry({ rgPath });
    const root = await createTestScratch("dohc-reg-");
    await writeFile(join(root, "canonical.md"), "registrymatch\n");
    await writeFile(join(root, "recipient.md"), "registrymatch\n");
    const batches: SearchBatch[] = [];

    await new Promise<void>((resolve, reject) => {
      registry
        .startSearch(
          1,
          root,
          "s1",
          { query: "registrymatch" },
          (batch) => {
            batches.push(batch);
            if (batch.done) resolve();
          },
          {
            isCurrent: () => true,
            signal: new AbortController().signal,
            allowPath: (path) => path === "canonical.md",
          },
        )
        .catch(reject);
    });

    expect(batches.flatMap((batch) => batch.entries).map((entry) => entry.path)).toEqual([
      "canonical.md",
    ]);
    await rm(root, { recursive: true, force: true });
  });
});
