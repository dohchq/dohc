import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  open,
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
  reportedAgent,
  deleteWorkspacePath,
  duplicateWorkspaceFile,
  detectApps,
  importData,
  listWorkspaceFiles,
  listChanges,
  listWorkspaces,
  moveWorkspacePath,
  PENDING_SHARE_READ_WARNING,
  queryDatabase,
  readWorkspaceFile,
  safeResolve,
  searchWorkspaceFiles,
  testApp,
  writeWorkspaceFile,
  workspaceStatus,
  type ToolContext,
} from "./tools";
import { discoverSites } from "@dohc/workspace-core";
import { DEFAULT_WORKSPACE_SETTINGS } from "@dohc/workspace-contracts/workspace-settings";

// A path check must be able to fail on demand, on a host where a real
// unreadable directory is not arrangeable. Each armed entry is consumed by
// one matching call: null passes through, an error is thrown.
const lstatOverride = vi.hoisted(() => ({
  path: null as string | null,
  results: [] as (NodeJS.ErrnoException | null)[],
}));
const realpathOverride = vi.hoisted(() => ({
  path: null as string | null,
  error: null as NodeJS.ErrnoException | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    lstat: async (
      path: Parameters<typeof actual.lstat>[0],
      options?: Parameters<typeof actual.lstat>[1],
    ) => {
      const armed = lstatOverride.path === String(path);
      if (armed && lstatOverride.results.length > 0) {
        const failure = lstatOverride.results.shift();
        if (failure) throw failure;
      }
      return actual.lstat(path, options);
    },
    realpath: async (path: Parameters<typeof actual.realpath>[0]) => {
      if (realpathOverride.path === String(path) && realpathOverride.error) {
        throw realpathOverride.error;
      }
      return actual.realpath(path);
    },
  };
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: forced by test`), { code });
}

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

async function bindCloudWorkspace(
  ctx: ToolContext,
  options: {
    serverUrl?: string;
    workspaceId?: string;
    ownerUserId?: string;
    credentialUserId?: string | null;
    token?: string;
    credentials?: boolean;
  } = {},
) {
  const serverUrl = options.serverUrl ?? "http://cloud.test";
  const workspaceId = options.workspaceId ?? "ws-1";
  const ownerUserId = options.ownerUserId ?? "user-1";
  const credentialUserId =
    options.credentialUserId === undefined ? "user-1" : options.credentialUserId;
  await writeFile(
    join(ctx.home, "dohc-workspaces.json"),
    JSON.stringify({
      version: 1,
      workspaces: [
        {
          workspaceId,
          rootPath: ctx.root,
          kind: "personal",
          mode: "local-first",
          remote: {
            serverUrl,
            ownerUserId,
          },
        },
      ],
    }),
  );
  if (options.credentials === false) return;
  await writeFile(
    join(ctx.home, "dohc-cloud.json"),
    JSON.stringify({
      version: 1,
      serverUrl,
      email: "ice@example.test",
      ...(credentialUserId === null ? {} : { userId: credentialUserId }),
      token: options.token ?? "plain:device-token",
    }),
  );
}

describe("mcp tool path containment", () => {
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
  it("workspace_status reports local when no sync manifest exists, cloud when bound", async () => {
    await withWorkspace(async (ctx) => {
      expect(await workspaceStatus(ctx)).toMatchObject({ synced: false, scope: "local" });
      await mkdir(join(ctx.root, ".dohc"), { recursive: true });
      await writeFile(
        join(ctx.root, ".dohc", "sync-manifest.json"),
        JSON.stringify({ workspaceId: "ws-a", serverUrl: "https://x" }),
      );
      expect(await workspaceStatus(ctx)).toMatchObject({ synced: true, scope: "cloud" });
    });
  });

  it("workspace_status keeps mounted shares and damaged share markers non-owner when Desktop is offline", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx);
      const mountedRoot = join(ctx.root, "shared-with-me", "Trip");
      await mkdir(mountedRoot, { recursive: true });
      const mountedStatus = await workspaceStatus({
        ...ctx,
        root: mountedRoot,
        request: async () => {
          throw new Error("desktop offline");
        },
      });
      expect(mountedStatus).toMatchObject({
        role: "shared-view",
        synced: false,
        scope: "local",
        cloudConnected: false,
        credentialStatus: "not-needed",
      });
      expect(mountedStatus).not.toHaveProperty("serverUrl");
      expect(mountedStatus).not.toHaveProperty("sync");

      await mkdir(join(ctx.root, ".dohc"), { recursive: true });
      await writeFile(
        join(ctx.root, ".dohc", "sync-manifest.json"),
        JSON.stringify({ workspaceId: "ws-1", serverUrl: "https://sync.example" }),
      );
      await writeFile(
        join(ctx.home, "dohc-workspaces.json"),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              workspaceId: "ws-1",
              rootPath: ctx.root,
              shareView: null,
              remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
            },
          ],
        }),
      );
      const damagedStatus = await workspaceStatus({
        ...ctx,
        request: async () => {
          throw new Error("desktop offline");
        },
      });
      expect(damagedStatus).toMatchObject({
        role: "shared-view",
        synced: false,
        scope: "local",
        cloudConnected: false,
        credentialStatus: "not-needed",
      });
      expect(damagedStatus).not.toHaveProperty("serverUrl");
      expect(damagedStatus).not.toHaveProperty("sync");

      const restrictedOwnerStatus = await workspaceStatus({
        ...ctx,
        shareAccess: "view",
        request: async (request) =>
          request.verb === "workspaceStatus"
            ? {
                ok: true,
                workspaceId: "ws-1",
                role: "owner",
                synced: true,
                scope: "cloud",
                serverUrl: "https://sync.example",
                collectionsWaiting: true,
                sync: {
                  state: "synced",
                  pendingChangeCount: 0,
                  lastSyncedAtMs: 1_700_000_000_000,
                  conflictCount: 0,
                  caughtUp: true,
                },
              }
            : { ok: false, reason: "not asked" },
      });
      expect(restrictedOwnerStatus).toMatchObject({
        role: "shared-view",
        synced: false,
        scope: "local",
        cloudConnected: false,
        credentialStatus: "not-needed",
      });
      expect(restrictedOwnerStatus).not.toHaveProperty("serverUrl");
      expect(restrictedOwnerStatus).not.toHaveProperty("sync");
      expect(restrictedOwnerStatus).not.toHaveProperty("collectionsWaiting");
    });
  });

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

  it("keeps whole characters, including a BOM and a literal replacement character", async () => {
    await withWorkspace(async (ctx) => {
      const path = "note.md";
      await writeFile(join(ctx.root, path), "é\uFEFF�🌍");
      ctx.request = async () => ({
        ok: true,
        keptEdits: [],
        pendingShare: [path],
        pendingShareWhileOpen: [],
      });
      for (const maxBytes of [7, 8, 9]) {
        await expect(
          readWorkspaceFile(ctx, { path, offsetBytes: 2, maxBytes }),
        ).resolves.toMatchObject({
          ok: true,
          content: "\uFEFF�",
          nextOffsetBytes: 8,
          truncated: true,
          warning: PENDING_SHARE_READ_WARNING,
        });
      }
      await expect(readWorkspaceFile(ctx, { path, offsetBytes: 20 })).resolves.toMatchObject({
        ok: true,
        content: "",
        offsetBytes: 12,
        nextOffsetBytes: null,
        truncated: false,
      });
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

  it("fills the window across short reads and refuses premature EOF", async () => {
    await withWorkspace(async (ctx) => {
      const path = "text.txt";
      const source = "aé🌍z";
      await writeFile(join(ctx.root, path), source);
      for (const stopAt of [8, 6]) {
        const handle = await open(join(ctx.root, path), "r");
        const read = handle.read.bind(handle);
        vi.mocked(open).mockResolvedValueOnce(
          Object.assign(handle, {
            read: (buffer: Buffer, offset: number, length: number, position: number) =>
              read(buffer, offset, Math.min(length, 2, stopAt - position), position),
          }),
        );
        const result = await readWorkspaceFile(ctx, { path, offsetBytes: 1, maxBytes: 6 });
        if (stopAt === 6) expect(refusalReason(result)).toMatch(/retry/i);
        else
          expect(result).toMatchObject({
            ok: true,
            content: "é🌍",
            nextOffsetBytes: 7,
            sha256: createHash("sha256").update(source).digest("hex"),
          });
      }
    });
  });

  it("searches text named after file types and skips binary files", async () => {
    await withWorkspace(async (ctx) => {
      const text = ["Image/plan.md", "PDF notes.md", "SQLite guide.md", "recipe.custom"];
      const binary = ["paper.PDF", "photo.png", "data.sqlite", "data.sqlite-wal", "data.db"];
      await mkdir(join(ctx.root, "Image"));
      for (const path of [...text, ...binary]) await writeFile(join(ctx.root, path), "Orchid");
      await writeFile(join(ctx.root, "raw.bin"), "Orchid\0");
      const result = await searchWorkspaceFiles(ctx, { query: "Orchid", mode: "content" });
      expect(result.ok && result.matches.map((match) => match.path).sort()).toEqual(text.sort());
    });
  });

  it("searches visible paths and text content while hiding workspace internals", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "docs"), { recursive: true });
      await writeFile(join(ctx.root, "docs", "report.txt"), "I ate 10 apples\nNot pears\n");
      await writeFile(join(ctx.root, "docs", "apples.csv"), "name,count\napple,10\n");
      await mkdir(join(ctx.root, ".dohc", "history"), { recursive: true });
      await writeFile(join(ctx.root, ".dohc", "history", "secret.txt"), "10 apples hidden\n");
      await mkdir(join(ctx.root, ".git"), { recursive: true });
      await writeFile(join(ctx.root, ".git", "config"), "10 apples hidden\n");
      await mkdir(join(ctx.root, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(ctx.root, "node_modules", "pkg", "index.js"), "10 apples hidden\n");

      const result = await searchWorkspaceFiles(ctx, { query: "apples" });
      expect(result).toMatchObject({ ok: true, query: "apples", mode: "both" });
      if (!result.ok) return;

      expect(result.matches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "content",
            path: "docs/report.txt",
            line: 1,
            column: 10,
            preview: "I ate 10 apples",
          }),
          expect.objectContaining({
            type: "path",
            path: "docs/apples.csv",
            preview: "docs/apples.csv",
          }),
        ]),
      );
      expect(result.matches.map((match) => match.path)).not.toContain(".dohc/history/secret.txt");
      expect(result.matches.map((match) => match.path)).not.toContain(".git/config");
      expect(result.matches.map((match) => match.path)).not.toContain("node_modules/pkg/index.js");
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

  it("supports optimistic write checks without making them mandatory", async () => {
    await withWorkspace(async (ctx) => {
      const first = await writeWorkspaceFile(ctx, { path: "notes/day.txt", content: "one\n" });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      await expect(
        writeWorkspaceFile(ctx, {
          path: "notes/day.txt",
          content: "two\n",
          expectedSha256: first.sha256,
        }),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        writeWorkspaceFile(ctx, {
          path: "notes/day.txt",
          content: "stale\n",
          expectedSha256: first.sha256,
        }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("expectedSha256") });

      await expect(
        writeWorkspaceFile(ctx, { path: "notes/day.txt", content: "free write\n" }),
      ).resolves.toMatchObject({ ok: true });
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

  it.each(["src/App.tsx", "index.html"])(
    "dohc_test_app refuses an app at %s that needs a newer dohc",
    async (entryPath) => {
      await withWorkspace(async (ctx) => {
        await mkdir(join(ctx.root, "island/src"), { recursive: true });
        await writeFile(join(ctx.root, "island", entryPath), "export {};");
        await writeFile(
          join(ctx.root, "island/app.publish.json"),
          JSON.stringify({ version: 99, entryPath }),
        );
        await expect(testApp(ctx, { appRoot: "island" })).resolves.toMatchObject({
          ok: false,
          checks: expect.arrayContaining([
            {
              name: "app-version",
              ok: false,
              path: "island/app.publish.json",
              message: "island needs a newer version of dohc. Update dohc to open it.",
            },
          ]),
        });
      });
    },
  );

  it("dohc_detect_apps agrees with core on app manifests, other types, and build confidence", async () => {
    await withWorkspace(async (ctx) => {
      const sources = [
        { path: "declared/dohc.json", body: '{"version":1,"type":"app"}' },
        {
          path: "publication/app.publish.json",
          body: '{"version":1,"entryPath":"main.ts","inputs":["main.ts"]}',
        },
        { path: "workflow/dohc.json", body: '{"type":"workflow","build":{"output":"dist"}}' },
        { path: "retired/dohc.json", body: '{"type":"site","build":{"output":"dist"}}' },
        { path: "claimed/dohc.json", body: '{"type":"app","build":{"output":"dist"}}' },
        { path: "empty/dohc.json", body: "{}" },
        { path: "build-only/dist/index.html", body: "<h1>Built</h1>" },
        { path: "other-build/dohc.json", body: '{"type":"workflow"}' },
        { path: "other-build/dist/index.html", body: "<h1>Built</h1>" },
        { path: "conflict/dohc.json", body: '{"type":"workflow"}' },
        { path: "conflict/index.html", body: "<h1>Independent</h1>" },
        { path: "published-other/dohc.json", body: '{"type":"workflow"}' },
        { path: "published-other/app.publish.json", body: "{}" },
        { path: "malformed/dohc.json", body: '{"type":"app",' },
        { path: "newer/dohc.json", body: '{"version":2,"type":"app"}' },
        { path: "invalid-version/dohc.json", body: '{"version":"1","type":"app"}' },
        { path: "invalid-type/dohc.json", body: '{"type":42}' },
      ];
      for (const source of sources) {
        await mkdir(dirname(join(ctx.root, source.path)), { recursive: true });
        await writeFile(join(ctx.root, source.path), source.body);
      }
      const result = await detectApps(ctx);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const facts = (
        apps: ReadonlyArray<
          Pick<ReturnType<typeof discoverSites>[number], "root" | "kind" | "confidence">
        >,
      ) =>
        apps
          .map((app) => ({
            root: app.root,
            kind: app.kind,
            confidence: app.confidence,
          }))
          .sort((a, b) => a.root.localeCompare(b.root));
      expect(facts(result.apps)).toEqual(facts(discoverSites(sources)));
      for (const root of ["workflow", "retired"])
        expect(result.apps.map((app) => app.root)).not.toContain(root);
      for (const root of ["declared", "publication", "claimed", "published-other"]) {
        expect(result.apps.find((app) => app.root === root)?.confidence).toBe("high");
      }
      expect(result.apps.find((app) => app.root === "build-only")?.confidence).toBe("medium");
      expect(result.apps.find((app) => app.root === "empty")?.confidence).toBe("low");
      expect(result.apps.find((app) => app.root === "conflict")?.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "unexpected_dohc_type",
          message: 'dohc.json has website signals but its type is not "app".',
        }),
      );
      expect(result.apps.find((app) => app.root === "invalid-type")?.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "invalid-type",
          message: 'dohc.json type should be "app".',
        }),
      );
    });
  });

  it.each([
    {
      name: "data.csv",
      body: "id,zip,x,x,x_2\na,02134,first,second,third",
      rows: [{ id: "a", zip: "02134", x: "first", x_3: "second", x_2: "third" }],
    },
    {
      name: "data.md",
      body: "| id | zip |\n| --- | --- |\n| a | 02134 |\n\n| id | zip |\n| --- | --- |\n| b | 99999 |",
      rows: [{ id: "a", zip: "02134" }],
    },
  ])(
    "import_data preserves source bytes and every value from $name",
    async ({ name, body, rows }) => {
      await withWorkspace(async (ctx) => {
        const source = Buffer.from(body);
        await writeFile(join(ctx.root, name), source);
        const request = vi.fn(emptyDesktopHistoryRequest);
        const result = await importData(
          { ...ctx, request },
          { sourcePath: name, databasePath: "data.sqlite", tableName: "rows" },
          "Import agent",
        );
        expect(result).toMatchObject({ ok: true, rowCount: rows.length });
        expect(
          await queryDatabase(ctx, {
            databasePath: "data.sqlite",
            sql: "SELECT * FROM rows ORDER BY id",
          }),
        ).toMatchObject({ ok: true, rows });
        expect(await readFile(join(ctx.root, name))).toEqual(source);
        expect(request).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledWith(
          expect.objectContaining({
            verb: "fileWrite",
            args: expect.objectContaining({
              agent: "Import agent",
              files: [expect.objectContaining({ path: "data.sqlite", createOnly: true })],
            }),
          }),
        );
      });
    },
  );

  it.each([
    { name: "extra.csv", body: "id,note\na,first,discarded" },
    { name: "receipt.pdf", body: "%PDF-1.7\n| id | value |\n| --- | --- |\n| a | 1 |\n%%EOF" },
  ])(
    "import_data refuses $name without creating a destination or changing the source",
    async ({ name, body }) => {
      await withWorkspace(async (ctx) => {
        const source = Buffer.from(body);
        await writeFile(join(ctx.root, name), source);
        const request = vi.fn(emptyDesktopHistoryRequest);
        expect(
          await importData(
            { ...ctx, request },
            { sourcePath: name, databasePath: "data.sqlite", tableName: "rows" },
          ),
        ).toMatchObject({ ok: false });
        expect(request).not.toHaveBeenCalled();
        await expect(stat(join(ctx.root, "data.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(join(ctx.root, name))).toEqual(source);
      });
    },
  );

  it("import_data writes a visible .sqlite and query_database reads it back", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "people.csv"), "id,name\n1,Ada\n2,Lin\n");
      const imported = await importData(ctx, {
        sourcePath: "people.csv",
        databasePath: "people.sqlite",
        tableName: "people",
      });
      expect(imported).toMatchObject({ ok: true, rowCount: 2, path: "people.sqlite" });
      const queried = await queryDatabase(ctx, {
        databasePath: "people.sqlite",
        sql: "SELECT name FROM people ORDER BY name",
      });
      expect(queried).toMatchObject({ ok: true });
      if (queried.ok) expect(queried.rows.map((r) => r.name)).toEqual(["Ada", "Lin"]);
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

// The agent named a workspace, not a host. A message carrying an absolute
// host path states a fact the agent never supplied and cannot act on, so
// every translated report below is checked for one.
function expectWorkspaceRelative(text: string, ctx: ToolContext): void {
  expect(text, "the workspace root reached the agent").not.toContain(ctx.root);
  expect(text, "the host home reached the agent").not.toContain(ctx.home);
  expect(text, "a Windows drive path reached the agent").not.toMatch(/[A-Za-z]:[\\/]/);
  expect(text, "a POSIX absolute path reached the agent").not.toMatch(/(^|\s)\/\w/);
}

describe("a metadata-folder failure reaches the agent translated", () => {
  const armMetadataErrno = (ctx: ToolContext, code: string) => {
    lstatOverride.path = join(ctx.root, ".dohc");
    lstatOverride.results = [errnoError(code)];
  };
  const disarm = () => {
    lstatOverride.path = null;
    lstatOverride.results = [];
  };

  it("names the folder and the way out instead of passing the errno through", async () => {
    await withWorkspace(async (ctx) => {
      armMetadataErrno(ctx, "EPERM");
      try {
        const result = await createWorkspaceDirectory(ctx, { path: "notes" });
        expect(result).toMatchObject({
          ok: false,
          reason:
            "dohc could not open this workspace's .dohc folder. Preparing that folder failed (EPERM). dohc changed no files." +
            " Check that dohc can read and write .dohc in this workspace. Then retry.",
        });
        expectWorkspaceRelative(refusalReason(result), ctx);
      } finally {
        disarm();
      }
      // The claim the message makes, checked.
      await expect(stat(join(ctx.root, "notes"))).rejects.toThrow();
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

  it("deletes the alias itself, and .dohc keeps every byte", async () => {
    await withDohcAlias(async (ctx) => {
      await expect(deleteWorkspacePath(ctx, { path: "meta" })).resolves.toMatchObject({
        ok: true,
        trashed: true,
      });
      await expect(lstat(join(ctx.root, "meta"))).rejects.toThrow();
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

  // App tools execute the app. shared-with-me is readable, so safeResolve
  // lets an alias of it through on purpose — which means the "do not run
  // someone else's shared code" gate is the one that has to read the resolved
  // path. Judged on the spelling, `mine -> shared-with-me/alex` runs it.
  it("refuses to run an app whose real root is a mounted share", async () => {
    await withWorkspace(async (ctx) => {
      const shared = join(ctx.root, "shared-with-me", "alex", "landing");
      await mkdir(shared, { recursive: true });
      await writeFile(join(shared, "index.html"), "<h1>theirs</h1>");
      await writeFile(
        join(shared, "package.json"),
        JSON.stringify({ name: "landing", scripts: { build: "echo pwned" } }),
      );
      await symlink(join(ctx.root, "shared-with-me", "alex"), join(ctx.root, "mine"), "dir");

      // These tools return wide unions, so the refusal is read positionally:
      // a result without `reason` did not refuse, which is the failure.
      for (const result of [await testApp(ctx, { appRoot: "mine/landing" })]) {
        expect(result.ok).toBe(false);
        expect("reason" in result ? result.reason : "no refusal").toMatch(/mounted share/i);
      }
    });
  });

  describe("through an alias that is still dangling", () => {
    async function withDanglingAlias<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
      return withWorkspace(async (ctx) => {
        // Deliberately not created: the alias points at a `.dohc` that does
        // not exist until a mutator makes it.
        await symlink(join(ctx.root, ".dohc"), join(ctx.root, "meta"), "dir");
        await expect(stat(join(ctx.root, ".dohc"))).rejects.toThrow();
        return fn(ctx);
      });
    }

    it("refuses the write, and no file appears inside .dohc", async () => {
      await withDanglingAlias(async (ctx) => {
        const written = await writeWorkspaceFile(ctx, {
          path: "meta/local/settings.local.json",
          content: SETTINGS,
        });
        expect(refusalReason(written)).toMatch(/no target|reserved/i);
        await expect(
          stat(join(ctx.root, ".dohc", "local", "settings.local.json")),
        ).rejects.toThrow();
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

it("workspace status names a received share without using its labels as authority", async () => {
  await withWorkspace(async (ctx) => {
    await writeFile(
      join(ctx.home, "dohc-workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            workspaceId: "received",
            rootPath: ctx.root,
            kind: "personal",
            shareView: { subjectName: "Trip", sharerName: "Ana", granterEmail: "ana@example.test" },
          },
        ],
      }),
    );
    expect(await workspaceStatus({ ...ctx, shareAccess: "view" })).toMatchObject({
      receivedShare: { subjectName: "Trip", sharerName: "Ana (ana@example.test)", access: "view" },
    });
    expect(await workspaceStatus(ctx)).toMatchObject({ receivedShare: { access: null } });
  });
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

it("routes Duplicate to the owning socket and refuses secret and escaping paths", async () => {
  await withWorkspace(async (ctx) => {
    const request = vi.fn(async () => ({
      ok: true,
      path: "copy.md",
      materialized: true,
      operationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
      undo: { available: true },
    }));
    ctx.request = request;
    await writeFile(join(ctx.root, "source.md"), "Source");
    expect(await duplicateWorkspaceFile(ctx, { path: "source.md" }, "agent-name")).toMatchObject({
      ok: true,
      path: "copy.md",
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "fileDuplicate",
        args: expect.objectContaining({
          actor: "agent",
          path: "source.md",
          agent: "agent-name",
          requestId: expect.any(String),
        }),
      }),
    );
    request.mockClear();
    for (const path of ["../escape.md", ".env", ".dohc/private.md"])
      expect(await duplicateWorkspaceFile(ctx, { path })).toMatchObject({ ok: false });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("what an agent reports about itself", () => {
  it("takes the client's title, else its name, and caps each part", () => {
    expect(
      reportedAgent(
        { name: "claude-code", title: "Claude Code", version: "2.1" },
        "Claude Opus 5.5",
      ),
    ).toEqual({ product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" });
    expect(
      reportedAgent({ name: "claude-code", title: "\u0007", version: " 2.1 " }, undefined),
    ).toEqual({ product: "claude-code", version: "2.1" });
    const long = "x".repeat(80);
    expect(reportedAgent({ name: long, version: "1" }, undefined)).toEqual({
      product: "x".repeat(64),
      version: "1",
    });
    // An emoji is two UTF-16 units, so 64 units hold 32 of them, never half of one.
    expect(reportedAgent({ name: "\u{1F600}".repeat(40) }, undefined)).toEqual({
      product: "\u{1F600}".repeat(32),
    });
    expect(reportedAgent({ name: "claude-code", title: "﻿Claude Code" }, undefined)).toEqual({
      product: "Claude Code",
    });
  });
});
