import { rgPath } from "@vscode/ripgrep";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildRipgrepArgs,
  createSearchRegistry,
  parseRipgrepLine,
  SEARCH_MAX_TOTAL_MATCHES,
  startRipgrepSearch,
  toSearchEntries,
  type SearchBatch,
} from "./workspaceSearch";
import { createTestScratch } from "./testTemp";

describe("buildRipgrepArgs", () => {
  it("pins the security-relevant base shape: json, exclusions, caps, -- terminator", () => {
    const args = buildRipgrepArgs({ query: "needle" });
    expect(args).toContain("--json");
    expect(args).toContain("--no-config");
    expect(args).toContain("--no-ignore-messages");
    for (const glob of ["!**/.dohc/**", "!**/.git/**", "!**/node_modules/**"]) {
      const at = args.indexOf(glob);
      expect(at, `${glob} present`).toBeGreaterThan(0);
      expect(args[at - 1]).toBe("-g");
    }
    expect(args.slice(args.indexOf("--max-filesize"))[1]).toBe("2M");
    expect(args.slice(args.indexOf("--max-count"))[1]).toBe("200");
    expect(args.slice(-2)).toEqual(["--", "needle"]);
  });

  it("always excludes secret-classified .env paths, case-insensitively, after user globs", () => {
    const args = buildRipgrepArgs({ query: "x", includeGlob: "*.env" });
    const include = args.indexOf("*.env");
    for (const glob of ["!**/*.env", "!**/.env/**"]) {
      const at = args.indexOf(glob);
      expect(at, `${glob} present`).toBeGreaterThan(0);
      // --iglob: the secret floor lowercases, so .ENV must exclude too.
      expect(args[at - 1]).toBe("--iglob");
      // After the user's include glob: last-match-wins keeps the floor
      // authoritative even against an explicit include of *.env.
      expect(at).toBeGreaterThan(include);
    }
  });
});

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

function matchEvent(overrides: {
  path?: string;
  lineText?: string;
  lineNumber?: number;
  submatches?: Array<{ start: number; end: number }>;
}): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: overrides.path ?? "notes/a.md" },
      lines: { text: overrides.lineText ?? "hello needle world\n" },
      line_number: overrides.lineNumber ?? 3,
      absolute_offset: 0,
      submatches: (overrides.submatches ?? [{ start: 6, end: 12 }]).map((s) => ({
        match: { text: "x" },
        ...s,
      })),
    },
  });
}

describe("toSearchEntries", () => {
  it("refuses traversal/absolute/reserved paths (validateUserWritePath rule)", () => {
    for (const path of ["../outside.md", "/etc/passwd", ".dohc/cred.json", "a\\..\\b"]) {
      const data = parseRipgrepLine(matchEvent({ path }));
      expect(toSearchEntries(data!), path).toEqual([]);
    }
  });
});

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

  it("stops at the total-match cap, kills the child, and flags limitHit", async () => {
    const root = await makeRoot();
    // 15 files x 300 matching lines; per-file cap 200 → 3000 candidates,
    // stream cap stops at 2000.
    const body = Array.from({ length: 300 }, (_, i) => `line ${i} capmatch`).join("\n");
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => writeFile(join(root, `cap-${i}.md`), body)),
    );
    const batches = await runSearch(root, { query: "capmatch" });
    const total = batches.reduce((sum, b) => sum + b.entries.length, 0);
    expect(total).toBe(SEARCH_MAX_TOTAL_MATCHES);
    expect(batches.at(-1)!.limitHit).toBe(true);
    expect(batches.at(-1)!.done).toBe(true);
  });
});

describe("createSearchRegistry", () => {
  const attachmentId = Symbol("workspace-attachment");
  const current = () => ({
    attachmentId,
    signal: new AbortController().signal,
    isCurrent: () => true,
  });

  function fakeStart(killed: string[]): typeof startRipgrepSearch {
    return (options) => {
      const settled = Promise.withResolvers<void>();
      let wasKilled = false;
      return {
        searchId: options.searchId,
        settled: settled.promise,
        kill: () => {
          if (wasKilled) return;
          wasKilled = true;
          killed.push(options.searchId);
          settled.resolve();
        },
      };
    };
  }

  it("kills the previous search when an owner starts a new one", async () => {
    const killed: string[] = [];
    const registry = createSearchRegistry({ rgPath: "/unused", start: fakeStart(killed) });
    const root = await createTestScratch("dohc-reg-");
    await registry.startSearch(1, root, "s1", { query: "a" }, () => {}, current());
    await registry.startSearch(1, root, "s2", { query: "b" }, () => {}, current());
    expect(killed).toEqual(["s1"]);
    await rm(root, { recursive: true, force: true });
  });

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
            attachmentId,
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

  it("refuses a root that does not resolve", async () => {
    const registry = createSearchRegistry({ rgPath: "/unused", start: fakeStart([]) });
    await expect(
      registry.startSearch(
        1,
        "/definitely/not/a/real/root",
        "s1",
        { query: "a" },
        () => {},
        current(),
      ),
    ).rejects.toThrow();
  });
});
