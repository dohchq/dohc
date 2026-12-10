import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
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
import { dirname, join, parse, relative, sep } from "node:path";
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
  publishApp,
  queryDatabase,
  readChange,
  readChat,
  readWorkspaceFile,
  requestDeclaredWriteTool,
  safeResolve,
  searchWorkspaceFiles,
  testApp,
  writeWorkspaceFile,
  workspaceStatus,
  type ToolContext,
} from "./tools";
import { DOHC_METADATA_GUARD, discoverSites, notARealFolderRefusal } from "@dohc/workspace-core";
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

async function withProcessPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });
  try {
    return await fn();
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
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

  it("dohc_create_app refuses traversal and .dohc", async () => {
    await withWorkspace(async (ctx) => {
      await expect(createApp(ctx, { appRoot: "../x" })).resolves.toMatchObject({ ok: false });
      await expect(createApp(ctx, { appRoot: ".dohc/x" })).resolves.toMatchObject({ ok: false });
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
  it("list_workspaces reads the desktop registry under home", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(
        join(ctx.home, "dohc-workspaces.json"),
        JSON.stringify({
          version: 1,
          workspaces: [{ workspaceId: "ws-a", rootPath: "/x/a", kind: "personal", mode: "local" }],
        }),
      );
      const result = await listWorkspaces(ctx);
      expect(result.workspaces).toEqual([
        { workspaceId: "ws-a", rootPath: "/x/a", kind: "personal" },
      ]);
    });
  });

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

  it("workspace_status shows who paused without treating the retained binding as active sync", async () => {
    await withWorkspace(async (ctx) => {
      const syncPause = {
        atMs: 42,
        author: { kind: "agent", agentId: "Claude", onBehalfOf: "person-local", depth: 0 },
      };
      await writeFile(
        join(ctx.home, "dohc-workspaces.json"),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              workspaceId: "ws-1",
              rootPath: ctx.root,
              kind: "personal",
              pausedRemote: { serverUrl: "https://server.test", ownerUserId: "owner" },
              syncPause,
            },
          ],
        }),
      );
      expect(await workspaceStatus(ctx)).toMatchObject({
        synced: false,
        scope: "local",
        syncPause,
      });
    });
  });

  it("workspace_status identifies this computer's person without an account", async () => {
    await withWorkspace(async (ctx) => {
      const syncPause = { atMs: 42, author: { kind: "person", personId: "local:person" } };
      await writeFile(join(ctx.home, "dohc-local-id.json"), JSON.stringify({ id: "local:person" }));
      await writeFile(
        join(ctx.home, "dohc-workspaces.json"),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              workspaceId: "ws-1",
              rootPath: ctx.root,
              kind: "personal",
              pausedRemote: { serverUrl: "https://server.test", ownerUserId: "owner" },
              syncPause,
            },
          ],
        }),
      );
      expect(await workspaceStatus(ctx)).toMatchObject({
        synced: false,
        syncPause: { atMs: 42, author: { kind: "person", personId: "local:person", self: true } },
      });
      await writeFile(join(ctx.home, "dohc-local-id.json"), JSON.stringify({ id: "local:other" }));
      const other = await workspaceStatus(ctx);
      expect(other.syncPause?.author).toEqual({
        kind: "person",
        personId: "local:person",
        self: false,
      });
    });
  });
  it("workspace_status reports a matching cloud credential as connected", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx);
      expect(await workspaceStatus(ctx)).toMatchObject({
        synced: true,
        scope: "cloud",
        workspaceId: "ws-1",
        serverUrl: "http://cloud.test",
        cloudConnected: true,
        credentialStatus: "available",
      });
      expect(await workspaceStatus(ctx)).not.toHaveProperty("remoteWorkspaceId");
    });
  });

  it("workspace_status treats a stored credential without userId as signed out", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx, { credentialUserId: null });
      expect(await workspaceStatus(ctx)).toMatchObject({
        cloudConnected: false,
        credentialStatus: "missing",
      });
    });
  });

  it("workspace_status disconnects credentials for another account on the same server", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx, { credentialUserId: "user-2" });
      expect(await workspaceStatus(ctx)).toMatchObject({
        synced: true,
        scope: "cloud",
        cloudConnected: false,
        credentialStatus: "account-mismatch",
      });
    });
  });

  it("workspace_status reports whether Collection updates wait, which documents have kept edits and which notes wait for the server, as the desktop answers", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx);
      const keptEdits = [
        {
          path: "plan.md",
          reason: "invalid-update",
          storedOn: "this-computer",
          incident: "outbox:delivery:0",
          recovery: "paused",
        },
        ...["old-1:delivery:0", "old-2:delivery:0"].map((incident) => ({
          path: "plan.md",
          reason: "restore-fenced",
          storedOn: "this-computer",
          incident,
          recovery: "paused",
          saveOnly: true,
        })),
      ];
      const pendingShare = ["notes/waiting.md"];
      const pendingShareWhileOpen = ["notes/new.md"];
      // The desktop answers from the engine's pull token: set while a pull is
      // unfinished, cleared by its terminal commit or by abandoning it.
      const liveSync = {
        state: "synced" as const,
        pendingChangeCount: 0,
        lastSyncedAtMs: 1_700_000_000_000,
        conflictCount: 0,
        caughtUp: true,
      };
      for (const [pull, waiting] of [
        ["unfinished", true],
        ["finished", false],
        ["abandoned", false],
      ] as const) {
        const asked: string[] = [];
        const status = await workspaceStatus({
          ...ctx,
          request: async (request) => {
            asked.push(request.verb);
            expect(request.args).toEqual({ cwd: ctx.root, actor: "agent" });
            if (request.verb === "liveKeptEdits")
              return { ok: true, keptEdits, pendingShare, pendingShareWhileOpen };
            if (request.verb !== "workspaceStatus")
              throw new Error(`unexpected CLI verb: ${request.verb}`);
            return {
              ok: true,
              workspaceId: "ws-1",
              role: "owner",
              synced: true,
              scope: "cloud",
              serverUrl: "http://cloud.test",
              sync: liveSync,
              collectionsWaiting: waiting,
            };
          },
        });
        expect(status, pull).toMatchObject({
          role: "owner",
          synced: true,
          sync: liveSync,
          collectionsWaiting: waiting,
          keptEdits,
          pendingShare,
          pendingShareWhileOpen,
        });
        expect(status).not.toHaveProperty("heldFiles");
        expect(status).not.toHaveProperty("syncFailure");
        expect(asked).toEqual(["workspaceStatus", "liveKeptEdits"]);
      }
      const unanswered = await workspaceStatus({
        ...ctx,
        request: async () => ({ ok: false, reason: "engine stopped" }),
      });
      expect(unanswered).toMatchObject({ role: "owner", synced: true });
      expect(unanswered).not.toHaveProperty("sync");
      expect(unanswered).not.toHaveProperty("collectionsWaiting");
      expect(unanswered).not.toHaveProperty("keptEdits");
      expect(unanswered).not.toHaveProperty("syncFailure");
      expect(unanswered).not.toHaveProperty("pendingShare");
      expect(unanswered).not.toHaveProperty("pendingShareWhileOpen");
      // A share profile holds no kept edits of its own, so it does not ask.
      const asked: string[] = [];
      const shared = await workspaceStatus({
        ...ctx,
        shareAccess: "edit",
        request: async (request) => {
          asked.push(request.verb);
          return {
            ok: true,
            workspaceId: "ws-1",
            role: "joined",
            synced: false,
            scope: "local",
            collectionsWaiting: false,
          };
        },
      });
      expect(shared).toMatchObject({ role: "joined", synced: false, scope: "local" });
      expect(shared).not.toHaveProperty("keptEdits");
      expect(shared).not.toHaveProperty("sync");
      expect(asked).toEqual(["workspaceStatus"]);
    });
  });

  it("workspace_status resolves encrypted safeStorage credentials from live desktop sync state", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx, { token: "enc:safeStorageBlob" });
      const cases = [
        ["synced", true, "desktop-managed"],
        ["syncing", true, "desktop-managed"],
        ["not-running", false, "desktop-managed"],
        ["not-connected", false, "missing"],
        ["account-unconfirmed", false, "account-mismatch"],
        ["sign-in-expired", false, "invalid"],
        ["update-required", false, "desktop-managed"],
      ] as const;
      for (const [state, cloudConnected, credentialStatus] of cases) {
        const status = await workspaceStatus({
          ...ctx,
          request: async (request) =>
            request.verb === "workspaceStatus"
              ? {
                  ok: true,
                  workspaceId: "ws-1",
                  role: "owner",
                  synced: true,
                  scope: "cloud",
                  serverUrl: "http://cloud.test",
                  sync: {
                    state,
                    pendingChangeCount: 0,
                    lastSyncedAtMs: state === "synced" ? 1234 : null,
                    conflictCount: 0,
                    caughtUp: state === "synced",
                  },
                }
              : { ok: false, reason: "not asked" },
        });
        expect(status, state).toMatchObject({
          cloudConnected,
          credentialStatus,
          sync: { state },
        });
      }
      // Without Desktop answering, encrypted credentials stay encrypted/disconnected.
      const offline = await workspaceStatus({
        ...ctx,
        request: async () => ({ ok: false, reason: "app not running" }),
      });
      expect(offline).toMatchObject({
        cloudConnected: false,
        credentialStatus: "encrypted",
      });
    });
  });

  it("forwards only Personal app actions from a joined workspace's profile", async () => {
    await withWorkspace(async (ctx) => {
      const asked: unknown[] = [];
      const joined: ToolContext = {
        ...ctx,
        shareAccess: "view",
        request: async (request) => {
          asked.push(request.args);
          return { kind: "personalFolder", path: "/personal", apps: [] };
        },
      };
      const workspaceId = "00000000-0000-4000-8000-000000000001";
      await expect(publishApp(joined, { action: "personalFolder", workspaceId })).resolves.toEqual({
        kind: "personalFolder",
        path: "/personal",
        apps: [],
      });
      expect(asked).toEqual([
        expect.objectContaining({ request: { action: "personalFolder", workspaceId } }),
      ]);
      // The desktop's socket decides which share views verify: a joined or narrow received share.
      await publishApp(joined, { action: "verifyFrontend", workspaceId, appRoot: "app" });
      expect(asked).toEqual([
        expect.anything(),
        expect.objectContaining({
          request: { action: "verifyFrontend", workspaceId, appRoot: "app" },
        }),
      ]);
      await expect(
        publishApp(joined, {
          action: "prepare",
          workspaceId,
          appRoot: "app",
          audience: "workspace",
        }),
      ).resolves.toEqual({ ok: false, reason: "App publication requires the owning workspace." });
      await expect(
        publishApp(joined, {
          action: "createLink",
          workspaceId,
          appRoot: "app",
          access: "view",
          operationId: "00000000-0000-4000-8000-000000000101",
        }),
      ).resolves.toEqual({ ok: false, reason: "App publication requires the owning workspace." });
      expect(asked).toHaveLength(2);
    });
  });

  it("workspace_status names shared files held back and the step for each, as the desktop answers", async () => {
    await withWorkspace(async (ctx) => {
      const heldFiles = {
        count: 1,
        files: [{ path: "mine.md", reason: "local-collision" }],
        message:
          "mine.md already has a file from this machine. Move or rename this file to receive the shared file.",
      };
      const status = await workspaceStatus({
        ...ctx,
        shareAccess: "view",
        request: async (request) =>
          request.verb === "workspaceStatus"
            ? {
                ok: true,
                workspaceId: "ws-1",
                role: "shared-view",
                synced: false,
                scope: "local",
                heldFiles,
              }
            : { ok: false, reason: "not asked" },
      });
      expect(status).toMatchObject({ heldFiles });
      const none = await workspaceStatus({
        ...ctx,
        shareAccess: "view",
        request: async (request) =>
          request.verb === "workspaceStatus"
            ? {
                ok: true,
                workspaceId: "ws-1",
                role: "shared-view",
                synced: false,
                scope: "local",
              }
            : { ok: false, reason: "not asked" },
      });
      expect(none).not.toHaveProperty("heldFiles");
    });
  });

  it("workspace_status says why sync stopped, as the desktop answers", async () => {
    await withWorkspace(async (ctx) => {
      await bindCloudWorkspace(ctx);
      const syncFailure = {
        code: "conflict-wait-limit",
        message:
          "Changes from another computer are waiting on the conflict in plan.md. They reached a limit, so dohc stopped receiving changes. Resolve the conflict to receive changes again.",
        detail:
          "DaemonRefusalError: conflict-wait-limit: … (path plan.md, origin device-d seq 7, retained ops 1, retained bytes 536870912)",
      };
      const status = await workspaceStatus({
        ...ctx,
        request: async (request) =>
          request.verb === "workspaceStatus"
            ? {
                ok: true,
                workspaceId: "ws-1",
                role: "owner",
                synced: true,
                scope: "cloud",
                syncFailure,
              }
            : { ok: false, reason: "not asked" },
      });
      expect(status).toMatchObject({ synced: true, syncFailure });
      // A shared view's profile never exposes owner sync failure or sync details.
      for (const shareAccess of ["view", "comment", "edit"] as const) {
        const shared = await workspaceStatus({
          ...ctx,
          shareAccess,
          request: async (request) =>
            request.verb === "workspaceStatus"
              ? {
                  ok: true,
                  workspaceId: "ws-1",
                  role: "shared-view",
                  synced: false,
                  scope: "local",
                  syncFailure,
                }
              : { ok: false, reason: "not asked" },
        });
        expect(shared, shareAccess).not.toHaveProperty("syncFailure");
        expect(shared, shareAccess).not.toHaveProperty("sync");
      }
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

  it("mutating tools work on platforms without durable legacy history", async () => {
    await withWorkspace(async (ctx) => {
      await withProcessPlatform("darwin", async () => {
        await expect(
          writeWorkspaceFile(ctx, { path: "notes/nested/plan.txt", content: "draft\n" }),
        ).resolves.toMatchObject({ ok: true });
        await expect(readFile(join(ctx.root, "notes/nested/plan.txt"), "utf8")).resolves.toBe(
          "draft\n",
        );
        await expect(createWorkspaceDirectory(ctx, { path: "new-folder" })).resolves.toMatchObject({
          ok: true,
        });
        await expect(readdir(join(ctx.root, "new-folder"))).resolves.toEqual([]);
      });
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

  it("supports bounded regex search and reports skipped large or binary files", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "notes.txt"), "One apple\nTwo apples\n");
      await writeFile(join(ctx.root, "big.txt"), "apple".repeat(100));
      await writeFile(join(ctx.root, "image.png"), Buffer.from([0, 1, 2, 3]));

      const regex = await searchWorkspaceFiles(ctx, {
        query: "two\\s+apples",
        regex: true,
      });
      expect(regex).toMatchObject({
        ok: true,
        matches: [
          expect.objectContaining({
            type: "content",
            path: "notes.txt",
            line: 2,
            column: 1,
          }),
        ],
      });

      const bounded = await searchWorkspaceFiles(ctx, {
        query: "apple",
        mode: "content",
        maxResults: 1,
      });
      expect(bounded).toMatchObject({ ok: true, matchCount: 1, limitHit: true });

      const skipped = await searchWorkspaceFiles(ctx, {
        query: "apple",
        mode: "content",
        maxFileBytes: 10,
      });
      expect(skipped).toMatchObject({ ok: true });
      if (skipped.ok) {
        expect(skipped.skipped).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: "big.txt",
              reason: expect.stringContaining("maxFileBytes"),
            }),
            expect.objectContaining({
              path: "image.png",
              reason: expect.stringContaining("binary"),
            }),
          ]),
        );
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

  it("denies reading secrets through an in-workspace symlink alias", async () => {
    await withWorkspace(async (ctx) => {
      const marker = "MCP_ALIAS_SECRET_7";
      await writeFile(join(ctx.root, ".env"), `API_KEY=${marker}\n`);
      await writeFile(join(ctx.root, ".env.local"), `LOCAL=${marker}\n`);
      // A symlink inside the workspace passes lexical validation and realpath
      // containment, but the read follows it to the secret: the resolved
      // real target must be classified too.
      await symlink(join(ctx.root, ".env"), join(ctx.root, "notes.md"));
      for (const path of ["notes.md", ".env.local"]) {
        const denied = await readWorkspaceFile(ctx, { path });
        expect(denied).toMatchObject({
          ok: false,
          reason: expect.stringContaining("protected"),
        });
        expect(JSON.stringify(denied)).not.toContain(marker);
      }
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

  it("reads history from engine moments only — legacy .dohc/history relics are ignored", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, ".dohc", "history"), { recursive: true });
      await writeFile(
        join(ctx.root, ".dohc", "history", "relic.json"),
        JSON.stringify({ id: "relic-1", summary: "Pre-flip edit" }),
      );

      await expect(
        writeWorkspaceFile(ctx, { path: "notes/plan.txt", content: "draft\n" }),
      ).resolves.toMatchObject({ ok: true });

      // Desktop main is the sole history authority. Its injected empty result
      // does not surface the relic, and an unknown id is honestly not found.
      await expect(listChanges(ctx, { includeFiles: true })).resolves.toMatchObject({
        count: 0,
        totalAvailable: 0,
      });
      await expect(readChange(ctx, { id: "relic-1" })).resolves.toMatchObject({
        ok: false,
      });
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

  it("moves paths and deletes recoverably (engine-recorded, trash-backed)", async () => {
    await withWorkspace(async (ctx) => {
      await writeWorkspaceFile(ctx, { path: "drafts/todo.txt", content: "ship\n" });
      const moved = await moveWorkspacePath(ctx, {
        fromPath: "drafts/todo.txt",
        toPath: "archive/todo.txt",
      });
      expect(moved).toMatchObject({
        ok: true,
        fromPath: "drafts/todo.txt",
        toPath: "archive/todo.txt",
      });
      await expect(readFile(join(ctx.root, "drafts/todo.txt"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(join(ctx.root, "archive/todo.txt"), "utf8")).resolves.toBe("ship\n");

      const deleted = await deleteWorkspacePath(ctx, { path: "archive/todo.txt" });
      expect(deleted).toMatchObject({ ok: true, path: "archive/todo.txt", trashed: true });
      await expect(readFile(join(ctx.root, "archive/todo.txt"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });

      expect(moved).not.toHaveProperty("recordedBy");
      expect(deleted).not.toHaveProperty("recordedBy");
    });
  });

  itDurableHistory("does not record unchanged directory creates", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "docs"), { recursive: true });

      const created = await createWorkspaceDirectory(ctx, { path: "docs" });

      expect(created).toMatchObject({ ok: true, path: "docs", unchanged: true });
      expect("changeSetId" in created).toBe(false);
      await expect(listChanges(ctx)).resolves.toMatchObject({
        count: 0,
        totalAvailable: 0,
      });
    });
  });

  it.each([undefined, 1, 2, "1", 0, null])(
    "dohc_detect_apps checks dohc.json version %s",
    async (version) => {
      await withWorkspace(async (ctx) => {
        await mkdir(join(ctx.root, "versioned"));
        await writeFile(join(ctx.root, "versioned/index.html"), "<p>App</p>");
        await writeFile(
          join(ctx.root, "versioned/dohc.json"),
          JSON.stringify({ version, type: "app", title: "Declared title" }),
        );
        const result = await detectApps(ctx);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const app = result.apps.find((app) => app.root === "versioned")!;
        if (version === 2) {
          expect(app.diagnostics).toContainEqual({
            severity: "error",
            code: "unsupported-version",
            path: "versioned/dohc.json",
            message: "versioned/dohc.json uses a newer version. Update dohc to read this file.",
          });
          expect(app.title).not.toBe("Declared title");
        } else if (version !== undefined && version !== 1) {
          expect(app.diagnostics).toContainEqual({
            severity: "error",
            code: "invalid-version",
            path: "versioned/dohc.json",
            message: "versioned/dohc.json has an invalid version. Set version to 1.",
          });
          expect(app.title).not.toBe("Declared title");
        } else {
          expect(app.title).toBe("Declared title");
          expect(app.diagnostics).toEqual([]);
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

  it("dohc_test_app finds an app.publish.json entry beside the app folder", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "books/portal"), { recursive: true });
      await writeFile(join(ctx.root, "books/portal.tsx"), "export {};");
      await writeFile(
        join(ctx.root, "books/portal/app.publish.json"),
        JSON.stringify({ version: 1, entryPath: "../portal.tsx" }),
      );
      await expect(testApp(ctx, { appRoot: "books/portal" })).resolves.toMatchObject({
        ok: true,
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "entry-file", ok: true, path: "books/portal.tsx" }),
        ]),
      });
    });
  });

  it("dohc_test_app reports a missing app.publish.json entry", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "broken"));
      await writeFile(
        join(ctx.root, "broken/app.publish.json"),
        JSON.stringify({ version: 1, entryPath: "src/App.tsx" }),
      );
      await expect(testApp(ctx, { appRoot: "broken" })).resolves.toMatchObject({
        ok: false,
        checks: expect.arrayContaining([
          {
            name: "entry-file",
            ok: false,
            path: "broken/src/App.tsx",
            message: "Entry file is missing.",
          },
        ]),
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

  it("dohc_create_app rejects existing non-empty folders", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "existing"), { recursive: true });
      await writeFile(join(ctx.root, "existing/file.txt"), "no overwrite");
      const request = vi.fn(ctx.request!);
      ctx.request = request;
      await expect(createApp(ctx, { appRoot: "existing" })).resolves.toMatchObject({ ok: false });
      expect(request).not.toHaveBeenCalled();
      expect(await readdir(join(ctx.root, "existing"))).toEqual(["file.txt"]);
      expect(await readFile(join(ctx.root, "existing/file.txt"), "utf8")).toBe("no overwrite");
    });
  });

  it.each([undefined, "", "  ", "  Ledger  ", '<Ledger & "quoted">'])(
    "dohc_create_app resolves the title %s",
    async (title) => {
      await withWorkspace(async (ctx) => {
        const result = await createApp(ctx, { appRoot: "finance/my_ledger", title });
        expect(result).toMatchObject({ ok: true });
        const app = await readFile(join(ctx.root, "finance/my_ledger/src/App.tsx"), "utf8");
        expect(app).toContain(`<h1>{${JSON.stringify(title?.trim() || "my_ledger")}}</h1>`);
        // A given title is the name the Apps list shows; without one, the folder's name is.
        await expect(testApp(ctx, { appRoot: "finance/my_ledger" })).resolves.toMatchObject({
          app: { title: title?.trim() || "my_ledger" },
        });
      });
    },
  );

  it("dohc_create_app reuses an empty folder but refuses an existing file", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "empty"));
      await expect(createApp(ctx, { appRoot: "empty" })).resolves.toMatchObject({ ok: true });
      await writeFile(join(ctx.root, "occupied"), "keep this file");
      await expect(createApp(ctx, { appRoot: "occupied" })).resolves.toMatchObject({
        ok: false,
        reason: "appRoot is not a directory: occupied",
      });
      expect(await readFile(join(ctx.root, "occupied"), "utf8")).toBe("keep this file");
    });
  });

  it.each([...TRAVERSALS, ".git/app", "shared-with-me/app", "Shared-With-Me/app"])(
    "dohc_create_app preserves path refusal for %s",
    async (appRoot) => {
      await withWorkspace(async (ctx) => {
        const request = vi.fn<NonNullable<ToolContext["request"]>>();
        ctx.request = request;
        await expect(createApp(ctx, { appRoot })).resolves.toMatchObject({ ok: false });
        expect(request).not.toHaveBeenCalled();
        expect(await readdir(ctx.root)).toEqual([]);
      });
    },
  );

  it.each([
    { appRoot: ".env/app", path: ".env/app/index.html" },
    { appRoot: "app", path: "app/styles.css" },
  ])(
    "dohc_create_app preserves authored path-policy refusal for $path",
    async ({ appRoot, path }) => {
      await withWorkspace(async (ctx) => {
        const refusal = {
          ok: false,
          written: [],
          path,
          reason: `History cannot record ${path}. Choose a non-secret path included by files.toml.`,
        };
        const request = vi.fn<NonNullable<ToolContext["request"]>>(async () => refusal);
        ctx.request = request;
        expect(await createApp(ctx, { appRoot }, "Client")).toEqual(refusal);
        expect(request).toHaveBeenCalledOnce();
        const sent = request.mock.calls[0]![0];
        expect(sent.verb).toBe("fileWrite");
        if (sent.verb !== "fileWrite") throw new Error("expected authored file write");
        expect(sent.args.actor).toBe("agent");
        expect(sent.args.agent).toBe("Client");
        expect(sent.args.files.every((file) => file.createOnly)).toBe(true);
        expect(await readdir(ctx.root)).toEqual([]);
      });
    },
  );

  it.each([".dohc", "shared-with-me"])(
    "dohc_create_app refuses an alias into %s",
    async (reserved) => {
      await withWorkspace(async (ctx) => {
        await mkdir(join(ctx.root, reserved));
        await symlink(join(ctx.root, reserved), join(ctx.root, "alias"), "junction");
        const request = vi.fn<NonNullable<ToolContext["request"]>>();
        ctx.request = request;
        await expect(createApp(ctx, { appRoot: "alias/new-app" })).resolves.toMatchObject({
          ok: false,
        });
        expect(request).not.toHaveBeenCalled();
        expect(await readdir(join(ctx.root, reserved))).toEqual([]);
      });
    },
  );

  it.each([".dohc", "shared-with-me"])(
    "dohc_resume_live_editing refuses an alias into %s before the socket",
    async (reserved) => {
      await withWorkspace(async (ctx) => {
        await mkdir(join(ctx.root, reserved));
        await symlink(join(ctx.root, reserved), join(ctx.root, "alias"), "junction");
        const request = vi.fn<NonNullable<ToolContext["request"]>>();
        ctx.request = request;
        await expect(
          requestDeclaredWriteTool(ctx, "dohc_resume_live_editing", { path: "alias/plan.md" }),
        ).resolves.toEqual({
          ok: false,
          reason: expect.stringContaining("path rejected (symlink resolves into"),
        });
        expect(request).not.toHaveBeenCalled();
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

  it("dohc_detect_apps finds configured, package, and static apps", async () => {
    await withWorkspace(async (ctx) => {
      await createApp(ctx, { appRoot: "configured", title: "Configured" });
      await mkdir(join(ctx.root, "static"), { recursive: true });
      await writeFile(join(ctx.root, "static/index.html"), "<h1>Static</h1>");
      await mkdir(join(ctx.root, "vitey"), { recursive: true });
      await writeFile(
        join(ctx.root, "vitey/package.json"),
        JSON.stringify({
          scripts: { dev: "vite", build: "vite build" },
          devDependencies: { vite: "^7.0.0" },
        }),
      );
      await writeFile(join(ctx.root, "vitey/vite.config.ts"), "export default {};");

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, detector: "mcp-local", count: 3 });
      if (!result.ok) return;
      // Matches workspace-core's siteKind/siteConfidence exactly: a real
      // index.html is a high-confidence static site, and a framework
      // config file (vite.config.ts) makes a site "configured"/"high" the
      // same way a dohc.json does — even with a package.json alongside it.
      expect(result.apps.map((site) => [site.root, site.kind, site.confidence])).toEqual([
        ["configured", "configured", "high"],
        ["static", "static", "high"],
        ["vitey", "configured", "high"],
      ]);
      expect(result.apps.find((site) => site.root === "vitey")).toMatchObject({
        scripts: { dev: "vite", build: "vite build" },
      });
    });
  });

  it("dohc_detect_apps finds an app declared only by app.publish.json, as workspace-core does", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "trip/trip-poll"), { recursive: true });
      await writeFile(
        join(ctx.root, "trip/trip-poll/app.publish.json"),
        JSON.stringify({ entryPath: "main.tsx", inputs: ["main.tsx"], packageMap: {} }),
      );
      await writeFile(
        join(ctx.root, "trip/trip-poll/main.tsx"),
        "document.body.textContent = 'Poll';",
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, count: 1 });
      if (!result.ok) return;
      expect(result.apps[0]).toMatchObject({
        root: "trip/trip-poll",
        kind: "configured",
        confidence: "high",
      });
      expect(result.apps[0]).toMatchObject(
        discoverSites(["trip/trip-poll/app.publish.json", "trip/trip-poll/main.tsx"])[0]!,
      );
    });
  });

  it("dohc_detect_apps classifies a framework-config-only folder the same way workspace-core does", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "framework-only"), { recursive: true });
      await writeFile(join(ctx.root, "framework-only/vite.config.ts"), "export default {};");

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "framework-only");
      expect(site).toMatchObject({ kind: "configured", confidence: "high" });
    });
  });

  it("dohc_detect_apps sets entry for a real build at a nested configured output, not just the conventional names", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "nested-output/public/dist"), { recursive: true });
      await writeFile(join(ctx.root, "nested-output/public/dist/index.html"), "<h1>Built</h1>");
      await writeFile(
        join(ctx.root, "nested-output/dohc.json"),
        JSON.stringify({ type: "app", build: { output: "public/dist" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "nested-output");
      expect(site?.entry).toBe("nested-output/public/dist/index.html");
    });
  });

  it("dohc_detect_apps prefers a real configured build output over a real conventional one", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "dual-output/dist"), { recursive: true });
      await writeFile(join(ctx.root, "dual-output/dist/index.html"), "<h1>Stale</h1>");
      await mkdir(join(ctx.root, "dual-output/public/dist"), { recursive: true });
      await writeFile(join(ctx.root, "dual-output/public/dist/index.html"), "<h1>Configured</h1>");
      await writeFile(
        join(ctx.root, "dual-output/dohc.json"),
        JSON.stringify({ type: "app", build: { output: "public/dist" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "dual-output");
      expect(site?.entry).toBe("dual-output/public/dist/index.html");
    });
  });

  it("dohc_detect_apps flags an invalid preview.mode the same way workspace-core's shared validator would", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "bad-preview-mode"), { recursive: true });
      await writeFile(join(ctx.root, "bad-preview-mode/index.html"), "<h1>Site</h1>");
      await writeFile(
        join(ctx.root, "bad-preview-mode/dohc.json"),
        JSON.stringify({ type: "app", preview: { mode: "invalid" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "bad-preview-mode");
      expect(site?.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "invalid-preview-mode",
          message: "dohc.json preview.mode must be static, dev, or build.",
        }),
      );
    });
  });

  it("dohc_detect_apps gives medium confidence to a folder detected only from a real build output", async () => {
    await withWorkspace(async (ctx) => {
      // No dohc.json, no package.json, no root-level index.html — the
      // only website signal at all is the real, conventional build
      // output. workspace-core's own siteConfidence returns "medium" for
      // exactly this (hasBuildOutputSignal), not "low" — the two
      // detectors have to agree on the same input.
      await mkdir(join(ctx.root, "build-only/dist"), { recursive: true });
      await writeFile(join(ctx.root, "build-only/dist/index.html"), "<h1>Built</h1>");

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "build-only");
      expect(site?.confidence).toBe("medium");
    });
  });

  it("dohc_detect_apps does not give an empty dohc.json high confidence, matching workspace-core's own detector", async () => {
    await withWorkspace(async (ctx) => {
      // {} parses cleanly (configPath set, no error diagnostic) but
      // declares no type at all — workspace-core's siteConfidence only
      // returns "high" for a config reason when it explicitly declares
      // type: "app"; a valid-but-empty config isn't itself a
      // high-confidence website signal. Both detectors have to agree on
      // the same dohc.json.
      await mkdir(join(ctx.root, "empty-config"), { recursive: true });
      await writeFile(join(ctx.root, "empty-config/dohc.json"), JSON.stringify({}));

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "empty-config");
      expect(site?.confidence).not.toBe("high");
    });
  });

  it("dohc_detect_apps returns repairable diagnostics for invalid dohc.json", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "broken"), { recursive: true });
      await writeFile(join(ctx.root, "broken/dohc.json"), "{");
      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, count: 1 });
      if (!result.ok) return;
      expect(result.apps[0]).toMatchObject({
        root: "broken",
        kind: "configured",
        diagnostics: [expect.objectContaining({ code: "invalid_dohc_json", severity: "error" })],
      });
    });
  });

  it("dohc_detect_apps rejects a dohc.json that parses to a non-object, mirroring workspace-core's code", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "not-an-object"), { recursive: true });
      await writeFile(join(ctx.root, "not-an-object/dohc.json"), "[]");
      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, count: 1 });
      if (!result.ok) return;
      expect(result.apps[0]).toMatchObject({
        root: "not-an-object",
        kind: "configured",
        confidence: "low",
        diagnostics: [
          expect.objectContaining({
            code: "invalid-config",
            severity: "error",
            message: "dohc.json must contain a JSON object.",
          }),
        ],
      });
    });
  });

  it("dohc_detect_apps rejects a package.json that parses to a non-object, mirroring workspace-core's code", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "pkg-not-an-object"), { recursive: true });
      // An index.html gives the folder an independent site signal so a
      // rejected package.json still surfaces as a site with a diagnostic,
      // instead of vanishing from dohc_detect_apps entirely (package.json alone
      // carries no site signal of its own once it fails the shape check).
      await writeFile(join(ctx.root, "pkg-not-an-object/index.html"), "<h1>Static</h1>");
      await writeFile(join(ctx.root, "pkg-not-an-object/package.json"), "[]");
      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, count: 1 });
      if (!result.ok) return;
      expect(result.apps[0]).toMatchObject({
        root: "pkg-not-an-object",
        kind: "static",
        scripts: {},
        diagnostics: [
          expect.objectContaining({
            code: "invalid-package-json",
            severity: "error",
            message: "package.json must contain a JSON object.",
          }),
        ],
      });
    });
  });

  it("dohc_detect_apps ignores non-site dohc.json unless website signals conflict", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "workflow"), { recursive: true });
      await writeFile(join(ctx.root, "workflow/dohc.json"), JSON.stringify({ type: "workflow" }));
      await mkdir(join(ctx.root, "conflict"), { recursive: true });
      await writeFile(join(ctx.root, "conflict/dohc.json"), JSON.stringify({ type: "workflow" }));
      await writeFile(join(ctx.root, "conflict/index.html"), "<h1>Conflict</h1>");

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true, count: 1 });
      if (!result.ok) return;
      expect(result.apps[0]).toMatchObject({
        root: "conflict",
        diagnostics: [expect.objectContaining({ code: "unexpected_dohc_type" })],
      });
    });
  });

  it("dohc_detect_apps ignores a non-site dohc.json whose only signal is a configured build.output PATH, not a real build", async () => {
    await withWorkspace(async (ctx) => {
      // Claims a build output at "dist", but nothing was ever actually
      // built there — matches workspace-core's hasIndependentWebsiteSignal:
      // an explicitly non-site config's own build.output claim can't be the
      // independent signal that overrides its own type declaration.
      await mkdir(join(ctx.root, "workflow-claims-build"), { recursive: true });
      await writeFile(
        join(ctx.root, "workflow-claims-build/dohc.json"),
        JSON.stringify({ type: "workflow", build: { output: "dist" } }),
      );
      await mkdir(join(ctx.root, "workflow-real-build/dist"), { recursive: true });
      await writeFile(join(ctx.root, "workflow-real-build/dist/index.html"), "<h1>Built</h1>");
      await writeFile(
        join(ctx.root, "workflow-real-build/dohc.json"),
        JSON.stringify({ type: "workflow" }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const roots = result.apps.map((site) => site.root);
      expect(roots).toContain("workflow-real-build");
      expect(roots).not.toContain("workflow-claims-build");
      // "workflow-real-build/dist" is workflow-real-build's own build
      // output, not an independent site — matches workspace-core's
      // discoverSites, which never promotes a build output's own
      // index.html into a separate site root.
      expect(roots).not.toContain("workflow-real-build/dist");
      const builtSite = result.apps.find((site) => site.root === "workflow-real-build");
      expect(builtSite?.buildOutputs).toContain("dist");
    });
  });

  it("dohc_detect_apps still finds an independent site at a path a sibling only claims as a build.output", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "portal"), { recursive: true });
      await writeFile(join(ctx.root, "portal/index.html"), "<h1>Portal</h1>");
      await writeFile(
        join(ctx.root, "portal/dohc.json"),
        JSON.stringify({ type: "app", build: { output: "dist" } }),
      );
      await mkdir(join(ctx.root, "portal/dist"), { recursive: true });
      await writeFile(
        join(ctx.root, "portal/dist/package.json"),
        JSON.stringify({ scripts: { dev: "vite" }, dependencies: { vite: "^5.0.0" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const roots = result.apps.map((site) => site.root);
      expect(roots).toContain("portal");
      expect(roots).toContain("portal/dist");
    });
  });

  it("dohc_detect_apps refuses to read a dohc.json over the 1 MiB metadata bound, the same way desktop's own detector does", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "oversized-config"), { recursive: true });
      await writeFile(join(ctx.root, "oversized-config/index.html"), "<h1>Site</h1>");
      // Pad past the 1 MiB bound with a JSON string value so the file is
      // still syntactically valid, in case the read ever silently succeeds.
      const padding = "x".repeat(1024 * 1024 + 1);
      await writeFile(
        join(ctx.root, "oversized-config/dohc.json"),
        JSON.stringify({ type: "app", title: padding }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "oversized-config");
      expect(site?.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "invalid_dohc_json",
          message: expect.stringMatching(/1 MiB metadata read limit/),
        }),
      );
    });
  });

  it("dohc_detect_apps drops an unsafe configured build.output (traversal) with the same diagnostic workspace-core would emit", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "site-unsafe-output"), { recursive: true });
      await writeFile(join(ctx.root, "site-unsafe-output/index.html"), "<h1>Site</h1>");
      await writeFile(
        join(ctx.root, "site-unsafe-output/dohc.json"),
        JSON.stringify({ type: "app", build: { output: "../../outside" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "site-unsafe-output");
      expect(site?.buildOutputs).toEqual([]);
      expect(site?.diagnostics).toContainEqual(
        expect.objectContaining({ code: "invalid-build-output" }),
      );
    });
  });

  it("dohc_detect_apps does not count a bare, empty build-output directory as a detected build", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "workflow-empty-dist/dist"), { recursive: true });
      await writeFile(
        join(ctx.root, "workflow-empty-dist/dohc.json"),
        JSON.stringify({ type: "workflow" }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      // No index.html inside dist/, no other website signal, and an
      // explicit non-site type — workspace-core would refuse this
      // candidate for the same reason.
      expect(result.apps.map((site) => site.root)).not.toContain("workflow-empty-dist");
    });
  });

  it("dohc_detect_apps does not treat a directory literally named index.html as a build artifact", async () => {
    await withWorkspace(async (ctx) => {
      // A directory, not a file, named index.html inside dist/ — stat()
      // alone is truthy for both; only isFile() tells them apart.
      await mkdir(join(ctx.root, "workflow-dir-index/dist/index.html"), { recursive: true });
      await writeFile(
        join(ctx.root, "workflow-dir-index/dohc.json"),
        JSON.stringify({ type: "workflow" }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.apps.map((site) => site.root)).not.toContain("workflow-dir-index");
    });
  });

  it("dohc_detect_apps requires a real web dependency or web-tool script token, not just any script", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "non-web-package"), { recursive: true });
      await writeFile(
        join(ctx.root, "non-web-package/package.json"),
        JSON.stringify({ name: "non-web-package", scripts: { build: "tsc" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.apps.map((site) => site.root)).not.toContain("non-web-package");
    });
  });

  it("dohc_detect_apps keeps a malformed dohc.json type visible with a diagnostic instead of silently dropping it", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "malformed-type"), { recursive: true });
      await writeFile(join(ctx.root, "malformed-type/dohc.json"), JSON.stringify({ type: 42 }));

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "malformed-type");
      expect(site).toBeDefined();
      expect(site?.diagnostics).toContainEqual(expect.objectContaining({ code: "invalid-type" }));
    });
  });

  it("dohc_detect_apps honors a configured preview.entry over the bare index.html fallback", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "docs/public"), { recursive: true });
      await writeFile(join(ctx.root, "docs/index.html"), "<h1>Fallback</h1>");
      await writeFile(join(ctx.root, "docs/public/index.html"), "<h1>Configured entry</h1>");
      await writeFile(
        join(ctx.root, "docs/dohc.json"),
        JSON.stringify({ type: "app", preview: { mode: "static", entry: "public/index.html" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "docs");
      expect(site).toMatchObject({
        root: "docs",
        entry: "docs/public/index.html",
        configuredPreviewMode: "static",
      });

      await expect(testApp(ctx, { appRoot: "docs" })).resolves.toMatchObject({
        ok: true,
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "entry-file", ok: true, path: "docs/public/index.html" }),
        ]),
      });
    });
  });

  it("dohc_detect_apps reports an invalid configured preview.entry and falls back to index.html", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "escape"), { recursive: true });
      await writeFile(join(ctx.root, "escape/index.html"), "<h1>Fallback</h1>");
      await writeFile(
        join(ctx.root, "escape/dohc.json"),
        JSON.stringify({ type: "app", preview: { entry: "../outside/index.html" } }),
      );

      const result = await detectApps(ctx);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      const site = result.apps.find((candidate) => candidate.root === "escape");
      expect(site).toMatchObject({
        root: "escape",
        entry: "escape/index.html",
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ code: "invalid-preview-entry", severity: "warning" }),
        ]),
      });
    });
  });

  it.each([
    {
      name: "data.csv",
      body: "id,zip,x,x,x_2\na,02134,first,second,third",
      rows: [{ id: "a", zip: "02134", x: "first", x_3: "second", x_2: "third" }],
    },
    {
      name: "data.json",
      body: '[{"id":"a","zip":"02134","flag":"true"}]',
      rows: [{ id: "a", zip: "02134", flag: "true" }],
    },
    {
      name: "data.jsonl",
      body: '{"id":"a","zip":"02134","flag":"true"}',
      rows: [{ id: "a", zip: "02134", flag: "true" }],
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
    { name: "unfinished.csv", body: 'id,note\na,"unfinished' },
    { name: "invalid.json", body: '[{"id":' },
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

  it("import_data keeps existing destination bytes", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "data.csv"), "id,note\na,first");
      const original = Buffer.from("existing database bytes");
      await writeFile(join(ctx.root, "data.sqlite"), original);
      expect(
        await importData(ctx, {
          sourcePath: "data.csv",
          databasePath: "data.sqlite",
          tableName: "rows",
        }),
      ).toMatchObject({ ok: false });
      expect(await readFile(join(ctx.root, "data.sqlite"))).toEqual(original);
    });
  });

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

  itDurableHistory(
    "import_data returns a structured failure without replacing an existing database",
    async () => {
      await withWorkspace(async (ctx) => {
        await writeFile(join(ctx.root, "people.csv"), "id,name\n1,Ada\n");
        await writeFile(join(ctx.root, "people.sqlite"), "already here\n");

        const imported = await importData(ctx, {
          sourcePath: "people.csv",
          databasePath: "people.sqlite",
          tableName: "people",
        });

        expect(imported).toMatchObject({
          ok: false,
          reason: "File already exists",
        });
        await expect(readFile(join(ctx.root, "people.sqlite"), "utf8")).resolves.toBe(
          "already here\n",
        );
        await expect(listChanges(ctx, { limit: 10 })).resolves.toMatchObject({
          changes: [],
        });
      });
    },
  );

  it("import_data refuses a hidden-internal (.dohc) database target", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "people.csv"), "id\n1\n");
      await expect(
        importData(ctx, {
          sourcePath: "people.csv",
          databasePath: ".dohc/x.sqlite",
          tableName: "t",
        }),
      ).resolves.toMatchObject({ ok: false });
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

  it("names the resource that ran out instead of the permission instruction", async () => {
    const instructions = new Map([
      ["ENOSPC", "The disk holding this workspace is full. Free disk space."],
      ["EDQUOT", "The disk quota for this workspace is used up. Free space, or raise the quota."],
      ["EMFILE", "dohc holds too many open files. Restart dohc."],
      ["ENFILE", "This computer holds too many open files. Close other apps."],
    ]);
    for (const [code, instruction] of instructions) {
      await withWorkspace(async (ctx) => {
        armMetadataErrno(ctx, code);
        try {
          const result = await createWorkspaceDirectory(ctx, { path: "notes" });
          const reason = refusalReason(result);
          expect(reason, code).toContain(`(${code})`);
          expect(reason, code).toContain(instruction);
          expect(reason, code).not.toContain("Check that dohc can read and write");
          expectWorkspaceRelative(reason, ctx);
        } finally {
          disarm();
        }
        // The claim the message makes, checked.
        await expect(stat(join(ctx.root, "notes"))).rejects.toThrow();
      });
    }
  });

  it("passes a guard refusal through whole", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, ".dohc"), "not a directory");
      const result = await createWorkspaceDirectory(ctx, { path: "notes" });
      expect(result).toMatchObject({
        ok: false,
        reason: notARealFolderRefusal(DOHC_METADATA_GUARD, {
          isSymbolicLink: () => false,
          isFile: () => true,
        }),
      });
    });
  });
});

describe("a refused recordability boundary leaves the filesystem alone", () => {
  async function withBlockedMetadataDir<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
    return withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, ".dohc"), "not a directory");
      return fn(ctx);
    });
  }

  // Every case below asserts this reason, so a tool refusing for some other
  // reason cannot pass as evidence that the boundary held.
  const BLOCKED =
    "dohc could not open this workspace's .dohc folder. A file is at .dohc, which must be a real folder. Remove or rename that file. Then retry.";

  it("refuses the directory, and no directory appears", async () => {
    await withBlockedMetadataDir(async (ctx) => {
      expect(await createWorkspaceDirectory(ctx, { path: "notes/2026" })).toMatchObject({
        ok: false,
        reason: BLOCKED,
      });
      await expect(stat(join(ctx.root, "notes", "2026"))).rejects.toThrow();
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

  it("refuses safeResolve for a path whose real target is inside .dohc", async () => {
    await withDohcAlias(async (ctx) => {
      for (const path of ["meta", "meta/local/settings.local.json", "meta/trash/x.md"]) {
        const resolved = await safeResolve(ctx, path);
        expect(resolved.ok, path).toBe(false);
        expectsReservedRefusal(refusalReason(resolved));
      }
    });
  });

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

  it("refuses the delete, and the settings file is still where it was", async () => {
    await withDohcAlias(async (ctx) => {
      const deleted = await deleteWorkspacePath(ctx, { path: "meta/local/settings.local.json" });
      expect(deleted.ok).toBe(false);
      expectsReservedRefusal(refusalReason(deleted));

      expect(await readFile(settingsPath(ctx.root), "utf8")).toBe(SETTINGS);
    });
  });

  it("refuses a move whose source or destination resolves into .dohc", async () => {
    await withDohcAlias(async (ctx) => {
      await writeFile(join(ctx.root, "note.md"), "visible");

      const out = await moveWorkspacePath(ctx, {
        fromPath: "meta/local/settings.local.json",
        toPath: "stolen.json",
      });
      expect(out.ok).toBe(false);
      expectsReservedRefusal(refusalReason(out));

      const into = await moveWorkspacePath(ctx, {
        fromPath: "note.md",
        toPath: "meta/note.md",
      });
      expect(into.ok).toBe(false);
      expectsReservedRefusal(refusalReason(into));

      expect(await readFile(settingsPath(ctx.root), "utf8")).toBe(SETTINGS);
      expect(await readFile(join(ctx.root, "note.md"), "utf8")).toBe("visible");
      await expect(stat(join(ctx.root, "stolen.json"))).rejects.toThrow();
    });
  });

  it("refuses the directory, and no directory appears inside .dohc", async () => {
    await withDohcAlias(async (ctx) => {
      const made = await createWorkspaceDirectory(ctx, { path: "meta/sneaky" });
      expect(made.ok).toBe(false);
      expectsReservedRefusal(refusalReason(made));
      await expect(stat(join(ctx.root, ".dohc", "sneaky"))).rejects.toThrow();
    });
  });

  it("refuses the read, so .dohc stays unreadable under any spelling", async () => {
    await withDohcAlias(async (ctx) => {
      const read = await readWorkspaceFile(ctx, { path: "meta/local/settings.local.json" });
      expect(read.ok).toBe(false);
      expectsReservedRefusal(refusalReason(read));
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

  it("renames the alias, and it is still only an alias", async () => {
    await withDohcAlias(async (ctx) => {
      await expect(
        moveWorkspacePath(ctx, { fromPath: "meta", toPath: "old-meta" }),
      ).resolves.toMatchObject({ ok: true });
      await expect(lstat(join(ctx.root, "meta"))).rejects.toThrow();
      expect((await lstat(join(ctx.root, "old-meta"))).isSymbolicLink()).toBe(true);
      expectsReservedRefusal(
        refusalReason(await readWorkspaceFile(ctx, { path: "old-meta/local/settings.local.json" })),
      );
      expect(await readFile(settingsPath(ctx.root), "utf8")).toBe(SETTINGS);
    });
  });

  it("deletes a live link to an ordinary folder without touching the folder", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "notes"), { recursive: true });
      await writeFile(join(ctx.root, "notes", "day.md"), "kept\n");
      await symlink(join(ctx.root, "notes"), join(ctx.root, "shortcut"), "dir");

      await expect(deleteWorkspacePath(ctx, { path: "shortcut" })).resolves.toMatchObject({
        ok: true,
      });
      await expect(lstat(join(ctx.root, "shortcut"))).rejects.toThrow();
      expect(await readFile(join(ctx.root, "notes", "day.md"), "utf8")).toBe("kept\n");
    });
  });

  // Holding back the final name does not skip the reserved rule: the parent
  // still resolves, and the rule reads that real path plus this name.
  it("still refuses deleting a live link that sits inside an aliased .dohc", async () => {
    await withDohcAlias(async (ctx) => {
      await mkdir(join(ctx.root, "notes"), { recursive: true });
      await symlink(join(ctx.root, "notes"), join(ctx.root, ".dohc", "inner"), "dir");

      const deleted = await deleteWorkspacePath(ctx, { path: "meta/inner" });
      expectsReservedRefusal(refusalReason(deleted));
      expect((await lstat(join(ctx.root, ".dohc", "inner"))).isSymbolicLink()).toBe(true);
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

    it("refuses the directory, and nothing appears inside .dohc", async () => {
      await withDanglingAlias(async (ctx) => {
        const made = await createWorkspaceDirectory(ctx, { path: "meta/sneaky" });
        expect(refusalReason(made)).toMatch(/no target|reserved/i);
        await expect(stat(join(ctx.root, ".dohc", "sneaky"))).rejects.toThrow();
      });
    });

    it("refuses the move, and nothing lands inside .dohc", async () => {
      await withDanglingAlias(async (ctx) => {
        await writeFile(join(ctx.root, "note.md"), "visible");

        const moved = await moveWorkspacePath(ctx, {
          fromPath: "note.md",
          toPath: "meta/note.md",
        });
        expect(refusalReason(moved)).toMatch(/no target|reserved/i);
        await expect(stat(join(ctx.root, ".dohc", "note.md"))).rejects.toThrow();
        expect(await readFile(join(ctx.root, "note.md"), "utf8")).toBe("visible");
      });
    });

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

    it("deletes the broken link itself, and .dohc survives it", async () => {
      await withDanglingAlias(async (ctx) => {
        await expect(deleteWorkspacePath(ctx, { path: "meta" })).resolves.toMatchObject({
          ok: true,
          trashed: true,
        });
        await expect(lstat(join(ctx.root, "meta"))).rejects.toThrow();
      });
    });

    it("renames the broken link, and it is still a broken link", async () => {
      await withDanglingAlias(async (ctx) => {
        await expect(
          moveWorkspacePath(ctx, { fromPath: "meta", toPath: "broken" }),
        ).resolves.toMatchObject({ ok: true });
        await expect(lstat(join(ctx.root, "meta"))).rejects.toThrow();
        expect((await lstat(join(ctx.root, "broken"))).isSymbolicLink()).toBe(true);
      });
    });

    it("still refuses a delete through the broken link", async () => {
      await withDanglingAlias(async (ctx) => {
        const deleted = await deleteWorkspacePath(ctx, { path: "meta/local/settings.local.json" });
        expect(refusalReason(deleted)).toMatch(/no target/i);
      });
    });

    // Climbing past the link does not skip the reserved re-decision: the
    // parent's real path plus this name is what the rule reads.
    it("still refuses deleting a broken link that really sits inside .dohc", async () => {
      await withWorkspace(async (ctx) => {
        await mkdir(join(ctx.root, ".dohc"), { recursive: true });
        await symlink(join(ctx.root, ".dohc", "absent"), join(ctx.root, ".dohc", "broken"), "dir");
        await symlink(join(ctx.root, ".dohc"), join(ctx.root, "alias"), "dir");

        const deleted = await deleteWorkspacePath(ctx, { path: "alias/broken" });
        expect(refusalReason(deleted)).toMatch(/reserved/i);
        expect((await lstat(join(ctx.root, ".dohc", "broken"))).isSymbolicLink()).toBe(true);
      });
    });
  });

  it("names the ignored area it hit, not the .dohc reservation", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, ".git", "refs"), { recursive: true });
      await symlink(join(ctx.root, ".git"), join(ctx.root, "history"), "dir");

      const reason = refusalReason(await safeResolve(ctx, "history/config"));
      expect(reason).toContain(".git");
      expect(reason).not.toContain("shared-with-me");
    });
  });

  it("still writes, reads and deletes through a symlink to an ordinary folder", async () => {
    await withWorkspace(async (ctx) => {
      await mkdir(join(ctx.root, "notes"), { recursive: true });
      await symlink(join(ctx.root, "notes"), join(ctx.root, "shortcut"), "dir");

      await expect(
        writeWorkspaceFile(ctx, { path: "shortcut/day.txt", content: "hello\n" }),
      ).resolves.toMatchObject({ ok: true });
      expect(await readFile(join(ctx.root, "notes", "day.txt"), "utf8")).toBe("hello\n");

      await expect(readWorkspaceFile(ctx, { path: "shortcut/day.txt" })).resolves.toMatchObject({
        ok: true,
        content: "hello\n",
      });

      await expect(deleteWorkspacePath(ctx, { path: "shortcut/day.txt" })).resolves.toMatchObject({
        ok: true,
      });
      await expect(stat(join(ctx.root, "notes", "day.txt"))).rejects.toThrow();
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

  // The visible-database rule is read off the NAME, so an alias carries its
  // own: a sidecar is transient and never a standalone file, and an alias that
  // spells `.sqlite` must not turn one into a queryable database.
  it("refuses a query whose database really is a sidecar", async () => {
    await withWorkspace(async (ctx) => {
      const bytes = await importedDatabase(ctx, "people.sqlite");
      await writeFile(join(ctx.root, "people.sqlite-wal"), bytes);
      await symlink(join(ctx.root, "people.sqlite-wal"), join(ctx.root, "records.sqlite"));

      const queried = await queryDatabase(ctx, {
        databasePath: "records.sqlite",
        sql: "SELECT name FROM people",
      });
      expect(queried).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not a visible database"),
      });
      expect(JSON.stringify(queried)).not.toContain(marker);
    });
  }, 10_000);

  // Climbing past a component realpath cannot resolve is safe only when
  // nothing is there. A permission error answers neither question, and reading
  // it as absence appends the component as spelling -- which is the exact
  // input the reserved rule must never decide on.
  it("refuses a path whose presence the filesystem would not report", async () => {
    await withWorkspace(async (ctx) => {
      // Dangling on purpose: realpath stops at `meta`, so lstat is what says
      // whether anything is there, and here lstat cannot say.
      await symlink(join(ctx.root, ".dohc"), join(ctx.root, "meta"), "dir");
      lstatOverride.path = join(ctx.root, "meta");
      lstatOverride.results = [errnoError("EACCES")];
      try {
        const resolved = await safeResolve(ctx, "meta/sneaky");
        expect(resolved.ok).toBe(false);
        const reason = refusalReason(resolved);
        expect(reason).toContain("EACCES");
        expect(reason).toMatch(/could not check/i);
      } finally {
        lstatOverride.path = null;
        lstatOverride.results = [];
      }
    });
  });

  it("names the workspace root, not the path, when the root will not resolve", async () => {
    await withWorkspace(async (ctx) => {
      const gone = { ...ctx, root: join(ctx.root, "gone") };
      const reason = refusalReason(await safeResolve(gone, "note.md"));
      expect(reason).toContain("ENOENT");
      expect(reason).toMatch(/workspace root/i);
      expect(reason).not.toMatch(/escapes workspace/i);
    });
  });

  // A filesystem root is the one path realpath returns with its separator, so
  // a workspace opened at one would compare against `C:\\` or `//` and refuse
  // every path inside itself as an escape.
  it("resolves inside a workspace whose root is the filesystem root", async () => {
    await withWorkspace(async (ctx) => {
      const fsRoot = parse(ctx.root).root;
      const resolved = await safeResolve(
        { ...ctx, root: fsRoot },
        relative(fsRoot, ctx.root).split(sep).join("/"),
      );
      expect(resolved).toMatchObject({
        ok: true,
        realRelative: relative(fsRoot, ctx.root).split(sep).join("/"),
      });
    });
  });

  it("tells a symlink cycle apart from a symlink with no target", async () => {
    await withWorkspace(async (ctx) => {
      await symlink(join(ctx.root, "pong"), join(ctx.root, "ping"), "dir");
      await symlink(join(ctx.root, "ping"), join(ctx.root, "pong"), "dir");
      await symlink(join(ctx.root, "absent"), join(ctx.root, "alias"), "dir");

      const cycle = refusalReason(await safeResolve(ctx, "ping"));
      expect(cycle).toContain("ELOOP");
      expect(cycle).not.toMatch(/create the target/i);

      expect(refusalReason(await safeResolve(ctx, "alias"))).toMatch(/create the target/i);
    });
  });

  // Same cleanup gap as the dangling link, one errno over: a link that leads
  // in a circle can only be removed, and refusing every path that touches one
  // refuses the removal too. A rename moves the entry without asking where it
  // points, so a cycle at the END of the path is the thing being deleted.
  describe("through a link that leads in a circle", () => {
    async function withCycle<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
      return withWorkspace(async (ctx) => {
        await symlink(join(ctx.root, "pong"), join(ctx.root, "ping"), "dir");
        await symlink(join(ctx.root, "ping"), join(ctx.root, "pong"), "dir");
        return fn(ctx);
      });
    }

    it("deletes the looping link, and the other half stays behind", async () => {
      await withCycle(async (ctx) => {
        await expect(deleteWorkspacePath(ctx, { path: "ping" })).resolves.toMatchObject({
          ok: true,
          trashed: true,
        });
        await expect(lstat(join(ctx.root, "ping"))).rejects.toThrow();
        expect((await lstat(join(ctx.root, "pong"))).isSymbolicLink()).toBe(true);
        await expect(stat(join(ctx.root, "pong"))).rejects.toThrow();
      });
    });

    it("renames the looping link, and it is still a link", async () => {
      await withCycle(async (ctx) => {
        await expect(
          moveWorkspacePath(ctx, { fromPath: "ping", toPath: "loop" }),
        ).resolves.toMatchObject({ ok: true });
        await expect(lstat(join(ctx.root, "ping"))).rejects.toThrow();
        expect((await lstat(join(ctx.root, "loop"))).isSymbolicLink()).toBe(true);
      });
    });

    it("still refuses a delete through the looping link", async () => {
      await withCycle(async (ctx) => {
        const deleted = await deleteWorkspacePath(ctx, { path: "ping/note.md" });
        const reason = refusalReason(deleted);
        expect(reason).toContain("ELOOP");
        expect(reason).toMatch(/cannot be resolved/i);
      });
    });
  });
});

describe("raw file writes preserve live documents", () => {
  it.each(["note.md", "note.MD", "note.markdown", "scene.excalidraw"])(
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

  it("names the tool that edits a Markdown document or a drawing", async () => {
    await withWorkspace(async (ctx) => {
      expect(await writeWorkspaceFile(ctx, { path: "note.md", content: "new" })).toMatchObject({
        ok: false,
        reason: expect.stringContaining("dohc_edit_document"),
      });
      expect(
        await writeWorkspaceFile(ctx, { path: "scene.excalidraw", content: "{}" }),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("dohc_edit_drawing") });
    });
  });

  it("refuses creating a live document before making parent directories", async () => {
    await withWorkspace(async (ctx) => {
      expect(
        await writeWorkspaceFile(ctx, { path: "draft/note.md", content: "new" }),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("live document") });
      expect(await readdir(ctx.root)).toEqual([]);
    });
  });

  it("cannot hide a document extension behind a file symlink", async () => {
    await withWorkspace(async (ctx) => {
      await writeFile(join(ctx.root, "note.md"), "original");
      await symlink(join(ctx.root, "note.md"), join(ctx.root, "alias.txt"));
      expect(await writeWorkspaceFile(ctx, { path: "alias.txt", content: "new" })).toMatchObject({
        ok: false,
        reason: expect.stringContaining("live document"),
      });
      expect(await readFile(join(ctx.root, "note.md"), "utf8")).toBe("original");
      expect((await lstat(join(ctx.root, "alias.txt"))).isSymbolicLink()).toBe(true);
    });
  });
});

it.each([null, "budget"] as const)("returns structured chat dispatch state: %s", async (paused) => {
  const response = {
    ok: true,
    thread: { id: "thread-1", title: "Audit", createdAtMs: 1, updatedAtMs: 1 },
    messages: [],
    projection: { path: ".dohc/chats/thread-1.md", readOnly: true, text: "" },
    dispatch: {
      paused,
      lastRun: { state: "failed", failureReason: "runner failed to start", exitCode: 7 },
    },
  };
  const request = vi.fn(async () => response);
  expect(
    await readChat({ root: "/workspace", home: "/home", request }, { threadId: "thread-1" }),
  ).toEqual(response);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "chat",
      args: { cwd: "/workspace", actor: "agent", threadId: "thread-1" },
    }),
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

it("uses the received selector for a legacy MCP subject fallback", async () => {
  await withWorkspace(async (ctx) => {
    await writeFile(
      join(ctx.home, "dohc-workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            workspaceId: "received",
            rootPath: ctx.root,
            kind: "personal",
            shareView: { grantedSelector: { paths: ["docs"], access: "view" } },
          },
        ],
      }),
    );
    expect(await workspaceStatus({ ...ctx, shareAccess: "view" })).toMatchObject({
      receivedShare: { subjectName: "a folder or file", access: "view" },
    });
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

it("does not blame the owner for an unconfirmed ended share or a group the recipient left", async () => {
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
            shareView: { shareId: "unknown", ended: true },
            sharedChannels: [{ shareId: "left", ended: true, left: true }],
          },
        ],
      }),
    );
    expect(await workspaceStatus(ctx)).not.toHaveProperty("removedShares");
    expect((await listWorkspaces(ctx)).workspaces[0]).not.toHaveProperty("removedShares");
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

  it("leaves out what it can't read and never guesses", () => {
    expect(reportedAgent(undefined, undefined)).toBeUndefined();
    expect(reportedAgent({ name: "  ", version: "2.1" }, undefined)).toBeUndefined();
    expect(reportedAgent({ name: 42, version: "2.1" }, "Opus")).toEqual({ model: "Opus" });
    expect(reportedAgent({ name: "Codex", version: "1.0\n" }, undefined)).toEqual({
      product: "Codex",
    });
  });
});
