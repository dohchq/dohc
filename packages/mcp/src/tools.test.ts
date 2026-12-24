import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createWorkspaceDirectory,
  createApp,
  deleteWorkspacePath,
  importData,
  listWorkspaceFiles,
  listChanges,
  listWorkspaces,
  moveWorkspacePath,
  queryDatabase,
  readWorkspaceFile,
  safeResolve,
  searchWorkspaceFiles,
  testApp,
  writeWorkspaceFile,
  workspaceStatus,
  type ToolContext,
} from "./tools";
import { DEFAULT_WORKSPACE_SETTINGS } from "@dohc/workspace-contracts/workspace-settings";

function refusalReason(result: { ok: true } | { ok: false; reason: string }): string {
  if (result.ok) throw new Error("expected a refusal, got a successful result");
  return result.reason;
}

const emptyDesktopHistoryRequest: NonNullable<ToolContext["request"]> = async (request) => {
  if (request.verb === "fileWrite") {
    const written: string[] = [];
    for (const file of request.args.files) {
      const target = join(request.args.cwd, file.path);
      const previous = await readFile(target).catch(() => null);
      const currentSha256 = createHash("sha256")
        .update(previous ?? Buffer.alloc(0))
        .digest("hex");
      if (file.expectedSha256 !== undefined && file.expectedSha256 !== currentSha256)
        return {
          ok: false,
          reason: "expectedSha256 does not match current file",
          written,
          currentSha256,
        };
      if (file.createOnly && previous) return { ok: false, reason: "File already exists", written };
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(file.contentBase64, "base64"));
      written.push(file.path);
    }
    return { ok: true, written };
  }
  // The desktop records the move or delete in History; here only the disk changes.
  if (request.verb === "fileMove") {
    await mkdir(dirname(join(request.args.cwd, request.args.toPath)), { recursive: true });
    await rename(
      join(request.args.cwd, request.args.fromPath),
      join(request.args.cwd, request.args.toPath),
    );
    return {
      ok: true,
      operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
      undo: { available: true },
      fromPath: request.args.fromPath,
      toPath: request.args.toPath,
    };
  }
  if (request.verb === "fileDelete") {
    await rm(join(request.args.cwd, request.args.path), { recursive: true });
    return {
      ok: true,
      operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
      undo: { available: true },
      path: request.args.path,
      trashed: true,
    };
  }
  if (request.verb === "moments") {
    return {
      changes: [],
      count: 0,
      totalAvailable: 0,
      hasMore: false,
      cursorMs: request.args.sinceMs ?? 0,
    };
  }
  if (request.verb === "moment") {
    return { ok: false, reason: `change not found: ${request.args.id}` };
  }
  throw new Error(`unexpected CLI verb in file-tools suite: ${request.verb}`);
};

async function withWorkspace<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "dohc-mcp-test-"));
  const root = join(base, "ws");
  const home = join(base, "home");
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  try {
    return await fn({
      root,
      home,
      request: emptyDesktopHistoryRequest,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

// Runs a test on Linux and skips it elsewhere. The tools have no platform
// gate of their own: "mutating tools work on platforms without durable legacy
// history" covers that.
const itDurableHistory = process.platform === "linux" ? it : it.skip;

const TRAVERSALS = [
  "../secret.txt",
  "%2e%2e/secret.txt",
  "%252e%252e/secret.txt",
  "/etc/passwd",
  ".dohc/sync-manifest.json",
];

describe("mcp tool path containment", () => {
  it("uses the live desktop file list for every received canvas read, search and listing", async () => {
    await withWorkspace(async (ctx) => {
      const folder = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
      const path = folder + "/Plan.md";
      const extra = folder + "/other.md";
      const blocked = folder + "/notes";
      const paths = [path];
      await mkdir(join(ctx.root, folder));
      for (const file of [path, extra, "outside.md"])
        await writeFile(join(ctx.root, file), "plans");
      let active = true;
      const calls: unknown[] = [];
      const shared: ToolContext = {
        ...ctx,
        shareAccess: "view",
        agentId: "helper",
        request: async (request) => {
          calls.push(request);
          if (!active) throw new Error("Access ended.");
          return { paths };
        },
      };
      expect((await readWorkspaceFile(shared, { path })).ok).toBe(false);
      const shareView = {
        shareId: "received",
        grantedSelector: { paths: [folder], access: "view", versionId: null },
      };
      await writeFile(
        join(ctx.home, "dohc-workspaces.json"),
        JSON.stringify({
          workspaces: [{ rootPath: ctx.root.replaceAll("\\", "/"), workspaceId: "ws", shareView }],
        }),
      );
      expect(await readWorkspaceFile(shared, { path })).toMatchObject({
        ok: true,
        content: "plans",
      });
      expect(await listWorkspaceFiles(shared)).toMatchObject({
        ok: true,
        entries: [{ path: folder }, { path }],
      });
      expect(await searchWorkspaceFiles(shared, { query: "plans" })).toMatchObject({
        ok: true,
        matches: [{ path }],
      });
      expect((await readWorkspaceFile(shared, { path: extra })).ok).toBe(false);
      expect((await searchWorkspaceFiles(shared, { query: "plans", path: "outside.md" })).ok).toBe(
        false,
      );
      expect((await listWorkspaceFiles(shared, { path: extra })).ok).toBe(false);
      await writeFile(join(ctx.root, blocked), "private plans");
      paths.push(blocked + "/shared.md");
      expect((await searchWorkspaceFiles(shared, { path: blocked, query: "private" })).ok).toBe(
        false,
      );
      expect((await listWorkspaceFiles(shared, { path: blocked })).ok).toBe(false);
      active = false;
      expect((await readWorkspaceFile(shared, { path })).ok).toBe(false);
      expect((await listWorkspaceFiles(shared)).ok).toBe(false);
      expect((await searchWorkspaceFiles(shared, { query: "plans" })).ok).toBe(false);
      expect(calls).toHaveLength(11);
      for (const call of calls)
        expect(call).toMatchObject({
          verb: "fileList",
          args: { agentId: "helper", cwd: ctx.root, shareId: "received" },
        });
    });
  });

  it("safeResolve accepts an in-root path and rejects every traversal", async () => {
    await withWorkspace(async (ctx) => {
      const ok = await safeResolve(ctx, "notes/day.md");
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.absolute.startsWith(ctx.root)).toBe(true);
      for (const evil of TRAVERSALS) {
        expect((await safeResolve(ctx, evil)).ok).toBe(false);
      }
    });
  });

  it("refuses a path that escapes via an in-tree symlink (realpath containment)", async () => {
    await withWorkspace(async (ctx) => {
      // A symlink that already exists inside the workspace but points outside
      // it: lexical validation passes, realpath containment must still refuse.
      const outside = await mkdtemp(join(tmpdir(), "dohc-mcp-outside-"));
      await writeFile(join(outside, "secret.txt"), "top secret");
      await symlink(outside, join(ctx.root, "escape"));
      const escaped = await safeResolve(ctx, "escape/secret.txt");
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.reason).toMatch(/symlink/i);
      await rm(outside, { recursive: true, force: true });
    });
  });

  it("refuses a reserved .dohc segment at any depth", async () => {
    await withWorkspace(async (ctx) => {
      for (const p of [".dohc/x", "notes/.dohc/x", "a/b/.DOHC/x"]) {
        expect((await safeResolve(ctx, p)).ok).toBe(false);
      }
    });
  });

  it("workspace file tools refuse traversal and .dohc internals", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "ok.txt"), "ok");
      for (const evil of TRAVERSALS) {
        await expect(listWorkspaceFiles(ctx, { path: evil })).resolves.toMatchObject({ ok: false });
        await expect(readWorkspaceFile(ctx, { path: evil })).resolves.toMatchObject({ ok: false });
        await expect(searchWorkspaceFiles(ctx, { path: evil, query: "ok" })).resolves.toMatchObject(
          {
            ok: false,
          },
        );
        await expect(
          writeWorkspaceFile(ctx, { path: evil, content: "nope" }),
        ).resolves.toMatchObject({ ok: false });
        await expect(createWorkspaceDirectory(ctx, { path: evil })).resolves.toMatchObject({
          ok: false,
        });
        await expect(
          moveWorkspacePath(ctx, { fromPath: "ok.txt", toPath: evil }),
        ).resolves.toMatchObject({ ok: false });
        await expect(deleteWorkspacePath(ctx, { path: evil })).resolves.toMatchObject({
          ok: false,
        });
      }
    });
  });

  it("shared-with-me is agent-READABLE but never agent-writable (share mounts)", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "shared-with-me", "alex"), { recursive: true });
      await writeFile(join(ctx.root, "shared-with-me", "alex", "brief.md"), "the brief");

      const listed = await listWorkspaceFiles(ctx, { path: "shared-with-me/alex" });
      expect(listed).toMatchObject({ ok: true });
      const read = await readWorkspaceFile(ctx, { path: "shared-with-me/alex/brief.md" });
      expect(read).toMatchObject({ ok: true, content: "the brief" });
      const found = await searchWorkspaceFiles(ctx, {
        path: "shared-with-me/alex",
        query: "brief",
      });
      expect(found).toMatchObject({ ok: true });

      await writeFile(join(ctx.root, "shared-with-me", "alex", ".env"), "API_KEY=x");
      await expect(
        readWorkspaceFile(ctx, { path: "shared-with-me/alex/.env" }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("protected") });
      const secretSearch = await searchWorkspaceFiles(ctx, {
        path: "shared-with-me/alex",
        query: "API_KEY",
      });
      expect(secretSearch).toMatchObject({ ok: true });
      if (secretSearch.ok) {
        expect(JSON.stringify(secretSearch)).not.toContain("API_KEY=x");
      }

      await writeFile(join(ctx.root, "shared-with-me", "alex", ".env.csv"), "k,v\nX,1");
      await expect(
        importData(ctx, {
          sourcePath: "shared-with-me/alex/.env.csv",
          databasePath: "laundered.sqlite",
          tableName: "t",
        }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("protected") });
      const secretDb = await queryDatabase(ctx, {
        databasePath: "shared-with-me/alex/.env.sqlite",
        sql: "SELECT 1",
      });
      expect(secretDb).toMatchObject({ ok: false, reason: expect.stringContaining("protected") });

      // The database file doesn't exist (open throws), but the failure must
      // never be the reserved prefix — mounted databases are queryable.
      const queried = await queryDatabase(ctx, {
        databasePath: "shared-with-me/alex/data.sqlite",
        sql: "SELECT 1",
      }).catch((error: unknown) => ({
        ok: false as const,
        reason: error instanceof Error ? error.message : String(error),
      }));
      expect(queried.ok).toBe(false);
      if (!queried.ok) expect(queried.reason).not.toContain("reserved");

      await expect(
        writeWorkspaceFile(ctx, { path: "shared-with-me/alex/brief.md", content: "hijack" }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("reserved") });
      await expect(
        createWorkspaceDirectory(ctx, { path: "shared-with-me/mine" }),
      ).resolves.toMatchObject({ ok: false });
      await expect(
        deleteWorkspacePath(ctx, { path: "shared-with-me/alex/brief.md" }),
      ).resolves.toMatchObject({ ok: false });
      await expect(
        moveWorkspacePath(ctx, {
          fromPath: "shared-with-me/alex/brief.md",
          toPath: "stolen.md",
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(await readFile(join(ctx.root, "shared-with-me", "alex", "brief.md"), "utf8")).toBe(
        "the brief",
      );
    });
  });

  it("app tools refuse mounted-share roots (no running someone else's code)", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "shared-with-me", "alex", "site"), { recursive: true });
      await writeFile(
        join(ctx.root, "shared-with-me", "alex", "site", "index.html"),
        "<!doctype html><title>shared</title>",
      );
      // Case variants name the same directory on case-insensitive
      // filesystems — the guard must hold for them too, not just the
      // canonical casing.
      for (const appRoot of ["shared-with-me/alex/site", "Shared-With-Me/alex/site"]) {
        for (const run of [() => testApp(ctx, { appRoot })]) {
          await expect(run()).resolves.toMatchObject({
            ok: false,
            reason: expect.stringContaining("mounted share"),
          });
        }
      }
    });
  });

  it("workspace mutations refuse a symlinked .dohc before changing visible files", async () => {
    await withWorkspace(async (ctx) => {
      const outside = await mkdtemp(join(tmpdir(), "dohc-mcp-metadata-outside-"));
      await symlink(outside, join(ctx.root, ".dohc"));

      // The refusal an agent reads is the same sentence the desktop shows a
      // user: what is at the path, what it must be, and the way out.
      const refusal =
        "dohc could not open this workspace's .dohc folder. A link is at .dohc, which must be a real folder. Remove or rename that link. Then retry.";
      await expect(createWorkspaceDirectory(ctx, { path: "notes" })).resolves.toMatchObject({
        ok: false,
        reason: refusal,
      });
      await expect(stat(join(ctx.root, "notes"))).rejects.toThrow();

      await rm(outside, { recursive: true, force: true });
    });
  });
});

describe("mcp tools operate on allowed paths", () => {
  it("writes, reads, and lists arbitrary visible files", async () => {
    await withWorkspace(async (ctx) => {
      const written = await writeWorkspaceFile(ctx, {
        path: "docs/report.html",
        content: "<h1>I ate 10 apples</h1>\n",
      });
      expect(written).toMatchObject({ ok: true, path: "docs/report.html" });

      const read = await readWorkspaceFile(ctx, { path: "docs/report.html" });
      expect(read).toMatchObject({
        ok: true,
        path: "docs/report.html",
        content: "<h1>I ate 10 apples</h1>\n",
      });
      if (read.ok) expect(read.sha256).toBe(written.ok ? written.sha256 : "");

      await expect(
        readWorkspaceFile(ctx, { path: "docs/report.html", maxBytes: 8, offsetBytes: 4 }),
      ).resolves.toMatchObject({
        ok: true,
        offsetBytes: 4,
        truncated: true,
        content: "I ate 10",
      });

      const listed = await listWorkspaceFiles(ctx, { path: "docs" });
      expect(listed).toMatchObject({ ok: true });
      if (listed.ok) {
        expect(listed.entries).toEqual([
          {
            path: "docs/report.html",
            kind: "file",
            bytes: 25,
            mediaType: "text/html",
          },
        ]);
      }

      expect(written).not.toHaveProperty("recordedBy");
    });
  });

  it("refuses split starts, stalled windows, and malformed text without changing raw reads", async () => {
    await withWorkspace(async (ctx) => {
      const path = "text.txt";
      await writeFile(join(ctx.root, path), "a🌍");
      const inside = await readWorkspaceFile(ctx, { path, offsetBytes: 2 });
      expect(refusalReason(inside)).toMatch(/offsetBytes.*base64/);
      const small = await readWorkspaceFile(ctx, { path, offsetBytes: 1, maxBytes: 3 });
      expect(refusalReason(small)).toMatch(/maxBytes.*3.*4/);
      for (const bytes of [Buffer.from([0x61, 0xff]), Buffer.from([0x61, 0xe2, 0x82])]) {
        await writeFile(join(ctx.root, path), bytes);
        expect(refusalReason(await readWorkspaceFile(ctx, { path }))).toMatch(/UTF-8.*base64/);
        await expect(
          readWorkspaceFile(ctx, { path, encoding: "base64", maxBytes: 2 }),
        ).resolves.toMatchObject({
          ok: true,
          content: bytes.subarray(0, 2).toString("base64"),
          nextOffsetBytes: bytes.length > 2 ? 2 : null,
        });
      }
    });
  });

  it("denies reading secret-backed file contents with a clear reason", async () => {
    await withWorkspace(async (ctx) => {
      const marker = "MCP_SECRET_MARKER_42";
      await writeFile(join(ctx.root, ".env"), `API_KEY=${marker}\n`);
      await mkdir(join(ctx.root, "config"), { recursive: true });
      await writeFile(join(ctx.root, "config", "prod.env"), `PROD=${marker}\n`);

      for (const path of [".env", "config/prod.env", "secrets%2eenv"]) {
        const denied = await readWorkspaceFile(ctx, { path });
        expect(denied).toMatchObject({
          ok: false,
          reason: expect.stringContaining("protected"),
        });
        expect(JSON.stringify(denied)).not.toContain(marker);
      }

      await writeFile(join(ctx.root, "environment.md"), "notes about env\n");
      await expect(readWorkspaceFile(ctx, { path: "environment.md" })).resolves.toMatchObject({
        ok: true,
      });
    });
  });

  it("never searches secret-backed files and reports the skip honestly", async () => {
    await withWorkspace(async (ctx) => {
      const marker = "MCP_SEARCH_SECRET_99";
      await writeFile(join(ctx.root, ".env"), `TOKEN=${marker}\n`);
      await writeFile(join(ctx.root, "readme.md"), `The word ${marker} in a normal file\n`);

      const result = await searchWorkspaceFiles(ctx, { query: marker });
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.matches.map((match) => match.path)).toEqual(["readme.md"]);
      expect(result.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ".env", reason: expect.stringContaining("protected") }),
        ]),
      );
      const byName = await searchWorkspaceFiles(ctx, { query: ".env", mode: "path" });
      expect(byName).toMatchObject({ ok: true });
      if (byName.ok) {
        expect(byName.matches.map((match) => match.path)).not.toContain(".env");
      }
    });
  });

  itDurableHistory(
    "preserves file modes and refuses symlink targets on workspace writes",
    async () => {
      await withWorkspace(async (ctx) => {
        const modePath = join(ctx.root, "scripts/run.sh");
        await mkdir(dirname(modePath), { recursive: true });
        await writeFile(modePath, "old\n");
        await chmod(modePath, 0o744);
        // Windows has no POSIX modes (chmod only toggles the read-only bit), so
        // pin what the platform can express: whatever stat reported before the
        // write must survive the engine overwrite. On POSIX that value is the
        // full 0o744 asserted below.
        const modeBefore = (await stat(modePath)).mode & 0o777;
        if (process.platform !== "win32") {
          expect(modeBefore).toBe(0o744);
        }

        const overwritten = await writeWorkspaceFile(ctx, {
          path: "scripts/run.sh",
          content: "new\n",
        });

        expect(overwritten).toMatchObject({ ok: true });
        expect((await stat(modePath)).mode & 0o777).toBe(modeBefore);

        const outside = await mkdtemp(join(tmpdir(), "dohc-mcp-symlink-target-"));
        try {
          await writeFile(join(outside, "target.txt"), "outside\n");
          await symlink(join(outside, "target.txt"), join(ctx.root, "linked.txt"));

          const linked = await writeWorkspaceFile(ctx, {
            path: "linked.txt",
            content: "nope\n",
          });

          expect(linked).toMatchObject({ ok: false });
          if (!linked.ok) expect(linked.reason).toContain("symlink");
          await expect(readFile(join(outside, "target.txt"), "utf8")).resolves.toBe("outside\n");
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });
    },
  );

  it("dohc_create_app scaffolds an app that dohc_test_app passes (engine-recorded)", async () => {
    await withWorkspace(async (ctx) => {
      const result = await createApp(ctx, { appRoot: "finance/ledger", title: "Ledger" });
      expect(result).toMatchObject({
        ok: true,
        appRoot: "finance/ledger",
        files: [
          "finance/ledger/dohc.json",
          "finance/ledger/app.publish.json",
          "finance/ledger/src/App.tsx",
          "finance/ledger/src/styles.css",
        ],
      });
      await expect(testApp(ctx, { appRoot: "finance/ledger" })).resolves.toMatchObject({
        ok: true,
        app: { kind: "configured", confidence: "high" },
        checks: expect.arrayContaining([
          {
            name: "entry-file",
            ok: true,
            path: "finance/ledger/src/App.tsx",
            message: "Entry file exists.",
          },
        ]),
      });
      await expect(listChanges(ctx, { includeFiles: true })).resolves.toMatchObject({
        count: 0,
      });
    });
  });

  it("import_data refuses a file that isn't UTF-8 and creates no database", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(
        join(ctx.root, "people.csv"),
        Buffer.from("id,name\n1,Jos\u00e9\n", "latin1"),
      );
      const args = { sourcePath: "people.csv", databasePath: "p.sqlite", tableName: "p" };
      const refused = await importData(ctx, args);
      expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining("UTF-8") });
      await expect(readFile(join(ctx.root, "p.sqlite"))).rejects.toThrow("ENOENT");
    });
  });

  it("query_database refuses anything but a single read-only SELECT", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "people.csv"), "id,name\n1,Ada\n");
      await importData(ctx, { sourcePath: "people.csv", databasePath: "p.sqlite", tableName: "p" });
      for (const sql of ["DELETE FROM p", "DROP TABLE p", "SELECT 1; DROP TABLE p"]) {
        await expect(queryDatabase(ctx, { databasePath: "p.sqlite", sql })).resolves.toMatchObject({
          ok: false,
        });
      }
    });
  });

  it("query_database refuses a non-visible-database target and bounds large results", async () => {
    await withWorkspace(async (ctx) => {
      // A real SQLite file that is not a visible-db path (wrong extension): the
      // visible-database guard refuses it even though the bytes are a database.
      await writeFile(join(ctx.root, "people.csv"), "id,name\n1,Ada\n");
      await importData(ctx, { sourcePath: "people.csv", databasePath: "p.sqlite", tableName: "p" });
      await expect(
        queryDatabase(ctx, { databasePath: "notes/data.txt", sql: "SELECT 1" }),
      ).resolves.toMatchObject({ ok: false });

      // Result work is bounded: a self cross-join would yield 40*40=1600 rows,
      // but the wrapper LIMITs to the cap so SQLite never materializes them all.
      const rows = Array.from({ length: 40 }, (_, i) => `${i},n${i}`).join("\n");
      await writeFile(join(ctx.root, "big.csv"), `id,name\n${rows}\n`);
      await importData(ctx, {
        sourcePath: "big.csv",
        databasePath: "big.sqlite",
        tableName: "big",
      });
      const queried = await queryDatabase(ctx, {
        databasePath: "big.sqlite",
        sql: "SELECT a.id FROM big a, big b",
      });
      expect(queried.ok).toBe(true);
      if (queried.ok) expect(queried.rows.length).toBe(1000);
    });
  });
});

describe("a symlink cannot alias a reserved area", () => {
  const settingsPath = (root: string) => join(root, ".dohc", "local", "settings.local.json");
  const SETTINGS = JSON.stringify({
    ...DEFAULT_WORKSPACE_SETTINGS,
    privacy: { confirmExternalLinks: false },
  });

  async function withDohcAlias<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
    return withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, ".dohc", "local"), { recursive: true });
      await writeFile(settingsPath(ctx.root), SETTINGS);
      await symlink(join(ctx.root, ".dohc"), join(ctx.root, "meta"), "dir");
      return fn(ctx);
    });
  }

  // The refusal has to name the constraint an agent hit, and the resolved
  // WORKSPACE-RELATIVE path is what names it -- an absolute host path would
  // say where the workspace lives, which no agent asked for.
  function expectsReservedRefusal(reason: string) {
    expect(reason).toMatch(/reserved/i);
    expect(reason).toContain(".dohc");
    expect(reason).not.toContain(tmpdir());
  }

  it("refuses the write, and the settings file is untouched", async () => {
    await withDohcAlias(async (ctx) => {
      const written = await writeWorkspaceFile(ctx, {
        path: "meta/local/settings.local.json",
        content: JSON.stringify(DEFAULT_WORKSPACE_SETTINGS),
      });
      expect(written.ok).toBe(false);
      expectsReservedRefusal(refusalReason(written));

      expect(await readFile(settingsPath(ctx.root), "utf8")).toBe(SETTINGS);
    });
  });

  it("refuses a write through an alias of shared-with-me but still reads it", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "shared-with-me", "acme"), { recursive: true });
      await writeFile(join(ctx.root, "shared-with-me", "acme", "plan.md"), "theirs");
      await symlink(join(ctx.root, "shared-with-me"), join(ctx.root, "inbox"), "dir");

      const written = await writeWorkspaceFile(ctx, {
        path: "inbox/acme/plan.md",
        content: "mine",
      });
      expect(written.ok).toBe(false);
      expect(refusalReason(written)).toMatch(/reserved/i);
      expect(await readFile(join(ctx.root, "shared-with-me", "acme", "plan.md"), "utf8")).toBe(
        "theirs",
      );

      await expect(readWorkspaceFile(ctx, { path: "inbox/acme/plan.md" })).resolves.toMatchObject({
        ok: true,
        content: "theirs",
      });
    });
  });
});

// safeResolve hands every tool both spellings of a path; a guard that decides
// authority has to read the resolved one. Each case here passes its guard on
// the name the agent asked for, and the guard is the last thing standing
// between the alias and the bytes behind it.
describe("a guard that decides authority reads the resolved path", () => {
  const marker = "MCP_ALIAS_LEAK_31";

  async function importedDatabase(ctx: ToolContext, path: string): Promise<Buffer> {
    await writeFile(join(ctx.root, "people.csv"), `id,name\n1,${marker}\n`);
    const imported = await importData(ctx, {
      sourcePath: "people.csv",
      databasePath: path,
      tableName: "people",
    });
    expect(imported).toMatchObject({ ok: true });
    return readFile(join(ctx.root, path));
  }

  it("refuses an import whose source really is a secret file", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, ".env.csv"), `k,v\nAPI_KEY,${marker}\n`);
      await symlink(join(ctx.root, ".env.csv"), join(ctx.root, "data.csv"));

      const imported = await importData(ctx, {
        sourcePath: "data.csv",
        databasePath: "people.sqlite",
        tableName: "people",
      });
      expect(imported).toMatchObject({ ok: false, reason: expect.stringContaining("protected") });
      expect(JSON.stringify(imported)).not.toContain(marker);
      // An import republishes what it reads, so the denial has to leave no
      // database behind either.
      await expect(stat(join(ctx.root, "people.sqlite"))).rejects.toThrow();
    });
  });

  it("refuses a query whose database really is a secret file", async () => {
    await withWorkspace(async (ctx) => {
      const bytes = await importedDatabase(ctx, "people.sqlite");
      await writeFile(join(ctx.root, ".env.sqlite"), bytes);
      await symlink(join(ctx.root, ".env.sqlite"), join(ctx.root, "records.sqlite"));

      const queried = await queryDatabase(ctx, {
        databasePath: "records.sqlite",
        sql: "SELECT name FROM people",
      });
      expect(queried).toMatchObject({
        ok: false,
        reason: expect.stringContaining("protected"),
      });
      expect(JSON.stringify(queried)).not.toContain(marker);
    });
  }, 10_000);
});

describe("raw file writes preserve live documents", () => {
  it.each(["note.MD", "scene.excalidraw"])(
    "refuses replacing %s without changing its bytes or creating metadata",
    async (path) => {
      await withWorkspace(async (ctx) => {
        await writeFile(join(ctx.root, path), "original");
        for (const encoding of ["utf8", "base64"] as const) {
          const result = await writeWorkspaceFile(ctx, {
            path,
            content: encoding === "base64" ? "bmV3" : "new",
            encoding,
          });
          expect(result).toMatchObject({
            ok: false,
            reason: expect.stringContaining("live document"),
          });
          expect(await readFile(join(ctx.root, path), "utf8")).toBe("original");
          expect(await readdir(ctx.root)).toEqual([path]);
        }
      });
    },
  );
});

it("tells agents when the owner removed access to a shared view or mounted share", async () => {
  await withWorkspace(async (ctx) => {
    await writeFile(
      join(ctx.home, "dohc-workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            workspaceId: "ws-a",
            rootPath: ctx.root,
            kind: "personal",
            shareView: { shareId: "view", ended: true },
            shareMounts: [
              { shareId: "mounted", ended: true },
              { shareId: "live", ended: false },
            ],
            confirmedRemovedShares: [
              { shareId: "view", removedAtMs: 100 },
              { shareId: "mounted", removedAtMs: 100 },
            ],
          },
        ],
      }),
    );
    const expected = ["view", "mounted"].map((shareId) => ({
      shareId,
      message: "The owner removed your access. Your local copy stays readable.",
    }));
    expect(await workspaceStatus(ctx)).toMatchObject({ removedShares: expected });
    expect((await listWorkspaces(ctx)).workspaces[0]).toMatchObject({ removedShares: expected });
  });
});

it("caches settled paged-read digests, guards racy timestamps, and invalidates on same-length and different-length writes", async () => {
  await withWorkspace(async (ctx) => {
    const filePath = join(ctx.root, "paged.txt");
    const firstContent = "alpha-".repeat(20_000);
    await writeFile(filePath, firstContent, "utf8");

    // Within the 2 s racy-stat window, digests are not cached so same-tick overwrites never go stale.
    const racyPage1 = await readWorkspaceFile(ctx, {
      path: "paged.txt",
      offsetBytes: 0,
      maxBytes: 1024,
    });
    expect(racyPage1).toMatchObject({ ok: true, bytes: firstContent.length, truncated: true });

    const secondContent = "bravo-".repeat(20_000);
    expect(secondContent.length).toBe(firstContent.length);
    await writeFile(filePath, secondContent, "utf8");
    const racyPage2 = await readWorkspaceFile(ctx, {
      path: "paged.txt",
      offsetBytes: 1024,
      maxBytes: 1024,
    });
    expect(racyPage2).toMatchObject({ ok: true, bytes: secondContent.length, truncated: true });
    if (!racyPage2.ok) return;
    expect(racyPage2.sha256).toBe(createHash("sha256").update(secondContent).digest("hex"));
    expect(racyPage2.content).toBe(secondContent.slice(1024, 2048));

    // Once the file's timestamps are outside the racy window, paged reads reuse the cached digest.
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 5_000);
    try {
      const page1 = await readWorkspaceFile(ctx, {
        path: "paged.txt",
        offsetBytes: 0,
        maxBytes: 1024,
      });
      const page2 = await readWorkspaceFile(ctx, {
        path: "paged.txt",
        offsetBytes: 1024,
        maxBytes: 1024,
      });
      expect(page1).toMatchObject({ ok: true, bytes: secondContent.length, truncated: true });
      expect(page2).toMatchObject({ ok: true, bytes: secondContent.length, truncated: true });
      if (!page1.ok || !page2.ok) return;
      expect(page2.sha256).toBe(page1.sha256);
      expect(page1.content + page2.content).toBe(secondContent.slice(0, 2048));

      // Exact same-length modification invalidates the cached digest immediately.
      const thirdContent = "delta-".repeat(20_000);
      expect(thirdContent.length).toBe(secondContent.length);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeFile(filePath, thirdContent, "utf8");
      const afterSameLength = await readWorkspaceFile(ctx, {
        path: "paged.txt",
        offsetBytes: 1024,
        maxBytes: 1024,
      });
      expect(afterSameLength).toMatchObject({ ok: true, bytes: thirdContent.length });
      if (!afterSameLength.ok) return;
      expect(afterSameLength.sha256).toBe(createHash("sha256").update(thirdContent).digest("hex"));
      expect(afterSameLength.sha256).not.toBe(page1.sha256);
      expect(afterSameLength.content).toBe(thirdContent.slice(1024, 2048));

      // Different-length modification also invalidates immediately.
      const fourthContent = "echo--".repeat(20_000) + "!";
      await writeFile(filePath, fourthContent, "utf8");
      const afterDifferentLength = await readWorkspaceFile(ctx, {
        path: "paged.txt",
        offsetBytes: 1024,
        maxBytes: 1024,
      });
      expect(afterDifferentLength).toMatchObject({ ok: true, bytes: fourthContent.length });
      if (!afterDifferentLength.ok) return;
      expect(afterDifferentLength.sha256).toBe(
        createHash("sha256").update(fourthContent).digest("hex"),
      );
      expect(afterDifferentLength.content).toBe(fourthContent.slice(1024, 2048));
    } finally {
      nowSpy.mockRestore();
    }
  });
});

it("lists nested directory trees with bounded traversal and deterministic order", async () => {
  await withWorkspace(async (ctx) => {
    for (let d = 0; d < 5; d += 1) {
      for (let s = 0; s < 5; s += 1) {
        const dir = join(ctx.root, `d${d}`, `s${s}`);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "leaf.txt"), `v-${d}-${s}`, "utf8");
      }
    }
    const listed = await listWorkspaceFiles(ctx, { recursive: true });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const files = listed.entries.filter((e) => e.kind === "file");
    const dirs = listed.entries.filter((e) => e.kind === "directory");
    expect(files).toHaveLength(25);
    expect(dirs).toHaveLength(30);
    const paths = listed.entries.map((e) => e.path);
    expect(paths).toEqual([...paths].sort((a, b) => a.localeCompare(b)));
  });
});
