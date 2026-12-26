import { workspaceFileRef } from "./resolveEngineFiles";
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { DaemonRefusalError, VERSIONED_METHOD, type Request } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import { createTestScratch } from "./testTemp";
import {
  createWorkspaceEngineCapture,
  type AuthoredPathChanges,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import {
  deleteWorkspacePathByHand,
  moveWorkspacePathByHand,
  prepareDeleteWorkspacePathAs,
  prepareMoveWorkspacePathAs,
  type PathChangeOptions,
} from "./workspaceFileMoves";
import { openedLocalState } from "../testing/preparedLocalState";
import { readLocalStateFrom } from "./workspaceLocalState";

const faults = vi.hoisted(
  () =>
    ({}) as {
      readdir?: (path: string) => boolean;
    },
);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const refused = (syscall: string, path: string) =>
    Object.assign(new Error(`EPERM: operation not permitted, ${syscall} '${path}'`), {
      code: "EPERM",
      syscall,
      path,
    });
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) =>
      faults.readdir?.(String(args[0]))
        ? Promise.reject(refused("scandir", String(args[0])))
        : actual.readdir(...args)) as typeof actual.readdir,
  };
});

const named = { kind: "agent", agentId: "Client name", onBehalfOf: "person-local" } as const;
const person = { kind: "human", humanId: "local:installation" } as const;
const unnamed = { kind: "agent", agentId: "dohc-mcp", onBehalfOf: "person-local" } as const;

async function write(root: string, path: string, contents: string | Uint8Array) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), contents);
}

const refusedFor = (method: string, path: string) => (request: Request) => {
  if (request.method === method && JSON.stringify(request.params).includes(`"${path}"`))
    throw new Error(`History refused ${path}.`);
};

async function fixture(
  options: {
    beforeRequest?: (request: Request) => void | Promise<void>;
  } = {},
) {
  const rootPath = await createTestScratch("dohc-file-moves-");
  const systemTrash = await createTestScratch("dohc-system-trash-");
  await mkdir(join(rootPath, ".dohc"));
  const workspaceId = "file-moves-test";
  const operation = {
    workspace: {
      workspaceId,
      rootPath,
      attachmentId: Symbol(),
      readOnly: false,
      shareView: undefined as unknown,
    },
    state: {},
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  };
  await openedLocalState(operation.workspace);
  let capture: WorkspaceEngineCapture | undefined;
  const attachmentId = Symbol("attachment");
  const sessions = mockDaemonSessions({
    rootPath,
    workspaceId,
    loopback: new VersionedLoopbackEngine(),
    nativeMove: true,
    ...(options.beforeRequest ? { beforeRequest: options.beforeRequest } : {}),
  });
  const engine = () => {
    capture ??= createWorkspaceEngineCapture({
      workspaceId,
      rootPath,
      attachmentId,
      rustEngineSessions: sessions,
    });
    return capture;
  };
  const trashItem = vi.fn(async (absolute: string) => {
    await rename(absolute, join(systemTrash, basename(absolute)));
  });
  const markDeleted = vi.fn();
  const pathOptions = (): PathChangeOptions => ({
    capture: engine(),
    requestId: "request",
    trashItem,
    markDeleted,
  });
  const settle = async () => {
    await engine().flush();
  };
  const rows = async () => (await engine().listMoments()).moments;
  const start = async () => {
    engine().start();
    await settle();
    return new Set((await rows()).map((row) => row.id));
  };
  const added = async (seen: ReadonlySet<string>) =>
    (await rows())
      .filter((row) => !seen.has(row.id))
      .map((row) => ({
        operation: row.operation,
        path: row.path,
        agentId: row.authors?.find((author) => author.kind === "agent")?.agentId,
      }))
      .sort((a, b) => a.path.localeCompare(b.path) || a.operation.localeCompare(b.operation));
  const workspaceTrash = async () =>
    existsSync(join(rootPath, ".dohc/local/trash"))
      ? (await readdir(join(rootPath, ".dohc/local/trash"))).filter(
          (name) => !/^(?:delete|move)-[a-f0-9]{64}\.json$/.test(name),
        )
      : [];
  // The system trash keeps the workspace trash's entry name, which ends with the file's own name.
  const systemTrashed = async (name: string) => {
    const entry = (await readdir(systemTrash)).find((entry) => entry.endsWith(`-${name}`));
    if (entry === undefined) throw new Error(`${name} is not in the system trash`);
    return join(systemTrash, entry);
  };
  const reference = async (path: string) => {
    const objectId = await engine().fileObjectIdForPath(path);
    if (!objectId) throw new Error("Fixture path is untracked: " + path);
    return workspaceFileRef(workspaceId, objectId);
  };
  return {
    reference,
    rootPath,
    systemTrash,
    systemTrashed,
    operation,
    engine,
    trashItem,
    markDeleted,
    settle,
    rows,
    start,
    added,
    workspaceTrash,
    move: (fromPath: string, toPath: string, by: MomentWriteAuthor = named, overwrite?: boolean) =>
      prepareMoveWorkspacePathAs(
        operation,
        { fromPath, toPath, ...(overwrite ? { overwrite } : {}) },
        by,
        pathOptions(),
      ).then((finish) => finish()),
    moveByHand: (fromPath: string, toPath: string) =>
      moveWorkspacePathByHand(operation, { fromPath, toPath }, person, {
        ...pathOptions(),
        capture: engine(),
      }),
    remove: (path: string, by: MomentWriteAuthor = named) =>
      prepareDeleteWorkspacePathAs(operation, path, by, pathOptions()).then((finish) => finish()),
    removeByHand: (path: string, capture: PathChangeOptions["capture"] | null = engine()) =>
      deleteWorkspacePathByHand(operation, path, person, {
        capture,
        requestId: "request",
        trashItem,
        markDeleted,
      }),
  };
}

describe("agent moves and deletes", () => {
  it("records one row per file under the agent, named or not, and none for a person's own move", async () => {
    const f = await fixture();
    await write(f.rootPath, "a.txt", "a");
    await write(f.rootPath, "notes/b.txt", "b");
    await write(f.rootPath, "notes/c.md", "# c\n");
    await write(f.rootPath, "photo.bin", new Uint8Array([0, 1, 2, 255]));
    const seen = await f.start();

    await rename(join(f.rootPath, "a.txt"), join(f.rootPath, "person.txt"));
    await f.settle();
    const outside = (await f.rows()).filter((row) => !seen.has(row.id));
    expect(outside.length).toBeGreaterThan(0);
    expect(outside.every((row) => row.authors === undefined)).toBe(true);
    for (const row of outside) seen.add(row.id);

    expect(await f.move("person.txt", "agent.txt")).toMatchObject({
      ok: true,
      operationId: expect.stringMatching(/^dohc-operation:[0-9a-f-]{36}$/),
      fromPath: "person.txt",
      toPath: "agent.txt",
    });
    expect(await f.move("notes", "archive/notes", unnamed)).toMatchObject({
      ok: true,
      operationId: expect.stringMatching(/^dohc-operation:[0-9a-f-]{36}$/),
      fromPath: "notes",
      toPath: "archive/notes",
    });
    expect(await f.remove("photo.bin")).toMatchObject({
      ok: true,
      path: "photo.bin",
      trashed: true,
    });
    await f.settle();

    expect(await f.added(seen)).toEqual([
      { operation: "rename", path: "agent.txt", agentId: "Client name" },
      { operation: "rename", path: "archive/notes/b.txt", agentId: "dohc-mcp" },
      { operation: "rename", path: "archive/notes/c.md", agentId: "dohc-mcp" },
      { operation: "delete", path: "photo.bin", agentId: "Client name" },
    ]);
    expect(await readFile(join(f.rootPath, "archive/notes/c.md"), "utf8")).toBe("# c\n");
    expect(existsSync(join(f.rootPath, "notes"))).toBe(false);
    expect(await readFile(await f.systemTrashed("photo.bin"))).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(await f.workspaceTrash()).toEqual([]);
    expect(f.markDeleted.mock.calls).toEqual([["person.txt"], ["notes"], ["photo.bin"]]);
    await f.engine().stop();
  });

  it("reports where to recover a replacement when the system trash refuses it", async () => {
    const f = await fixture();
    await write(f.rootPath, "source.txt", "new");
    await write(f.rootPath, "dest.txt", "previous");
    await f.start();
    try {
      f.trashItem.mockRejectedValueOnce(new Error("Trash unavailable"));
      const result = await f.move("source.txt", "dest.txt", named, true);
      expect(result).toMatchObject({
        ok: true,
        replaced: { path: "dest.txt", trashed: false, withoutHistory: [] },
      });
      if (!result.ok || !result.replaced?.trashPath) throw new Error("Missing recovery path");
      expect(await readFile(join(f.rootPath, result.replaced.trashPath), "utf8")).toBe("previous");
    } finally {
      await f.engine().stop();
    }
  });

  it("stops a folder delete at the file History refuses, puts the rest back, and names the files deleted", async () => {
    const f = await fixture({
      beforeRequest: refusedFor(VERSIONED_METHOD.textDelete, "dir/2.txt"),
    });
    for (const n of [1, 2, 3]) await write(f.rootPath, `dir/${n}.txt`, String(n));
    const seen = await f.start();
    const result = await f.remove("dir");
    expect(result).toEqual({
      ok: false,
      deleted: ["dir/1.txt"],
      path: "dir/2.txt",
      reason: expect.stringContaining("dir/2.txt"),
    });
    expect(result.ok ? "" : result.reason).toContain(
      "dir/1.txt left dir for the workspace trash as .dohc/local/trash/",
    );
    await f.settle();
    expect((await readdir(join(f.rootPath, "dir"))).sort()).toEqual(["2.txt", "3.txt"]);
    expect(f.trashItem).not.toHaveBeenCalled();
    expect(await f.added(seen)).toEqual([
      { operation: "delete", path: "dir/1.txt", agentId: "Client name" },
    ]);
    await f.engine().stop();
  });
});

describe("a file that grew too large to sync", () => {
  const outgrow = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await write(f.rootPath, "grown.txt", "short\n");
    await write(f.rootPath, "other.txt", "other\n");
    const seen = await f.start();
    await write(f.rootPath, "grown.txt", Buffer.alloc(11 * 1024 * 1024, "a"));
    return seen;
  };

  it("leaves History when it is deleted", async () => {
    const f = await fixture();
    const seen = await outgrow(f);
    try {
      expect(await f.remove("grown.txt")).toMatchObject({ trashed: true });
      expect(await f.added(seen)).toEqual([
        { operation: "delete", path: "grown.txt", agentId: named.agentId },
      ]);
    } finally {
      await f.engine().stop();
    }
  });

  it("leaves History when a person deletes it, alone or with its folder", async () => {
    const f = await fixture();
    await write(f.rootPath, "docs/grown.txt", "short\n");
    const seen = await outgrow(f);
    await write(f.rootPath, "docs/grown.txt", Buffer.alloc(11 * 1024 * 1024, "a"));
    try {
      await f.removeByHand("grown.txt");
      await f.removeByHand("docs");
      expect(await f.added(seen)).toEqual([
        { operation: "delete", path: "docs/grown.txt", agentId: undefined },
        { operation: "delete", path: "grown.txt", agentId: undefined },
      ]);
    } finally {
      await f.engine().stop();
    }
  });

  it.each([
    ["grown.txt", "moved.txt", "grown.txt", "moved.txt"],
    ["docs", "notes", "docs/grown.txt", "notes/grown.txt"],
  ])("takes its older version along when %s moves", async (from, to, before, after) => {
    const f = await fixture();
    await write(f.rootPath, before, "short\n");
    await f.start();
    await write(f.rootPath, before, Buffer.alloc(11 * 1024 * 1024, "a"));
    try {
      const object = await f.engine().fileObjectIdForPath(before);
      expect(object).toBeTruthy();
      await f.move(from, to);
      expect(await f.engine().fileObjectIdForPath(after)).toBe(object);
      expect(await f.engine().fileObjectIdForPath(before)).toBeNull();
    } finally {
      await f.engine().stop();
    }
  });

  it("leaves History when another file replaces it", async () => {
    const f = await fixture();
    await outgrow(f);
    try {
      const moved = await f.engine().fileObjectIdForPath("other.txt");
      const result = await f.move("other.txt", "grown.txt", named, true);
      expect(result.ok && result.replaced).toStrictEqual({
        path: "grown.txt",
        trashed: true,
        withoutHistory: ["grown.txt"],
      });
      expect(await readFile(join(f.rootPath, "grown.txt"), "utf8")).toBe("other\n");
      expect(await f.engine().fileObjectIdForPath("grown.txt")).toBe(moved);
    } finally {
      await f.engine().stop();
    }
  });
});

describe("a person's folder rename that changes only its case", () => {
  it("records each file at its new name and keeps its identity", async () => {
    const f = await fixture();
    await write(f.rootPath, "docs/a.md", "a");
    await write(f.rootPath, "docs/sub/b.txt", "b");
    const seen = await f.start();
    const before = await f.reference("docs/a.md");

    expect(await f.moveByHand("docs", "Docs")).toMatchObject({ path: "Docs" });
    await f.settle();

    expect(await f.added(seen)).toEqual([
      { operation: "rename", path: "Docs/a.md", agentId: undefined },
      { operation: "rename", path: "Docs/sub/b.txt", agentId: undefined },
    ]);
    expect(await f.reference("Docs/a.md")).toEqual(before);
    expect(await readdir(f.rootPath)).toContain("Docs");
    await f.engine().stop();
  });

  it("puts the folder's name back when History refuses a file", async () => {
    const f = await fixture({
      beforeRequest: refusedFor(VERSIONED_METHOD.textRename, "docs/b.txt"),
    });
    await write(f.rootPath, "docs/a.txt", "a");
    await write(f.rootPath, "docs/b.txt", "b");
    await f.start();
    const before = await f.reference("docs/a.txt");

    await expect(f.moveByHand("docs", "Docs")).rejects.toThrow();
    await f.settle();

    expect(await f.reference("docs/a.txt")).toEqual(before);
    expect(await readdir(f.rootPath)).toContain("docs");
    expect(await readFile(join(f.rootPath, "docs/b.txt"), "utf8")).toBe("b");
    await f.engine().stop();
  });
});

describe("a folder with a live page", () => {
  const refusal = [
    `dohc cannot move "notes" while a page in it has live editing on`,
    "Stop live editing for every page in this folder, then move the folder again.",
  ].join(String.fromCharCode(10));
  async function ownedFixture() {
    const methods: string[] = [],
      checks: Array<{ path: string; change: string | undefined }> = [];
    const f = await fixture({
      beforeRequest: (request) => {
        methods.push(request.method);
        if (request.method !== VERSIONED_METHOD.textCheckMove) return;
        const params = request.params as {
          path: string;
          change?: "movePage" | "moveFolder" | "delete";
        };
        checks.push({ path: params.path, change: params.change });
        if (
          (params.change === "moveFolder" || params.change === "delete") &&
          "notes/page.md".startsWith(`${params.path}/`)
        ) {
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "live-folder-page-owned", retry: "no" },
            null,
          );
        }
      },
    });
    await write(f.rootPath, "notes/page.md", "page");
    await write(f.rootPath, "drafts/plain.md", "plain");
    const seen = await f.start();
    return { ...f, methods, checks, seen };
  }

  it("refuses the move from the app, the CLI and MCP, with no relay, before anything changes", async () => {
    const f = await ownedFixture();
    const from = f.methods.length;
    expect(await f.move("notes", "moved")).toMatchObject({ ok: false, reason: refusal });
    await expect(f.moveByHand("notes", "moved")).rejects.toMatchObject({
      name: "LiveFolderError",
      message: refusal,
    });
    expect(f.checks.filter((check) => check.path === "notes")).toEqual([
      { path: "notes", change: "moveFolder" },
      { path: "notes", change: "moveFolder" },
    ]);
    expect(
      f.methods
        .slice(from)
        .filter(
          (method) =>
            method !== VERSIONED_METHOD.textCheckMove &&
            /capture|delete|rename|write/i.test(method),
        ),
    ).toEqual([]);
    expect(await readFile(join(f.rootPath, "notes/page.md"), "utf8")).toBe("page");
    expect(existsSync(join(f.rootPath, "moved"))).toBe(false);
    await f.settle();
    expect(await f.added(f.seen)).toEqual([]);
  });
});

describe("agent move and delete admission", () => {
  async function refusingFixture() {
    const f = await fixture();
    const engine: Omit<AuthoredPathChanges, "policy"> = {
      readDuplicate: async () => null,
      hasPath: async () => false,
      duplicateFile: async () => {
        throw new Error("unexpected Duplicate");
      },
      recordDisk: vi.fn(async () => []),
      moveFile: vi.fn(async () => false),
      rename: vi.fn(async () => {
        throw new Error("Admission should have refused");
      }),
      delete: vi.fn(async () => {
        throw new Error("Admission should have refused");
      }),
      undoDelete: vi.fn(async () => undefined),
    };
    // The policy is read once the queued change runs, as the capture seam reads it.
    const changePathsAs = vi.fn(
      async (
        _paths: readonly string[],
        _authored: unknown,
        work: (changes: AuthoredPathChanges) => Promise<unknown>,
      ) => await work({ ...engine, policy: await readWorkspaceEnginePolicy(f.rootPath) }),
    ) as WorkspaceEngineCapture["changePathsAs"];
    const options: PathChangeOptions = {
      capture: { changePathsAs },
      requestId: "request",
      trashItem: vi.fn(),
      markDeleted: vi.fn(),
    };
    return {
      ...f,
      recorded: engine,
      move: (fromPath: string, toPath: string, overwrite?: boolean) =>
        prepareMoveWorkspacePathAs(
          f.operation,
          { fromPath, toPath, ...(overwrite ? { overwrite } : {}) },
          named,
          options,
        ).then((finish) => finish()),
      remove: (path: string) =>
        prepareDeleteWorkspacePathAs(f.operation, path, named, options).then((finish) => finish()),
    };
  }

  it("refuses a folder that holds a secret file", async () => {
    const f = await refusingFixture();
    const folder = "app";
    const path = "app/.env";
    await write(f.rootPath, path, "x");
    expect(await f.move(folder, "elsewhere")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("History cannot record"),
    });
    expect(await f.remove(folder)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("History cannot record"),
    });
    // It names the path that can't be kept, not the file that could.
    await write(f.rootPath, "notes/plan.md", "plan");
    expect(await f.move("notes/plan.md", "notes/plan.env")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("History cannot record notes/plan.env."),
    });
    expect(f.recorded.recordDisk).not.toHaveBeenCalled();
    expect(await readFile(join(f.rootPath, path), "utf8")).toBe("x");
  });

  it("refuses a link, as the path or inside a folder", async () => {
    const f = await refusingFixture();
    await write(f.rootPath, "target.txt", "t");
    await mkdir(join(f.rootPath, "dir"));
    await symlink(join(f.rootPath, "target.txt"), join(f.rootPath, "link.txt"));
    await symlink(join(f.rootPath, "target.txt"), join(f.rootPath, "dir/link.txt"));
    for (const path of ["link.txt", "dir"]) {
      expect(await f.remove(path)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not links"),
      });
      expect(await f.move(path, "moved")).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not links"),
      });
    }
    // A link onto its own target is not the same entry, so overwrite stays refused.
    expect(await f.move("link.txt", "target.txt", true)).toMatchObject({ ok: false });
    expect(f.recorded.recordDisk).not.toHaveBeenCalled();
    expect(await readFile(join(f.rootPath, "target.txt"), "utf8")).toBe("t");
  });
});

describe.skipIf(process.platform === "linux")("a move into a folder files.toml leaves out", () => {
  // The rule names the folder `private`, and the disk names it `Private`.
  async function leftOutFixture() {
    const f = await fixture();
    await write(f.rootPath, ".dohc/files.toml", '[[rule]]\npath = "private/**"\ntracked = false\n');
    await write(f.rootPath, "Private/there.md", "there");
    await write(f.rootPath, "notes/a.md", "a");
    return { ...f, seen: await f.start() };
  }

  it("refuses an agent's before anything moves", async () => {
    const f = await leftOutFixture();
    try {
      for (const [from, to] of [
        ["notes/a.md", "Private/a.md"],
        ["notes", "Private/notes"],
      ] as const) {
        expect(await f.move(from, to)).toMatchObject({
          ok: false,
          reason: expect.stringContaining("History cannot record Private/"),
        });
      }
      expect(await readFile(join(f.rootPath, "notes/a.md"), "utf8")).toBe("a");
      expect(await f.added(f.seen)).toEqual([]);
    } finally {
      await f.engine().stop();
    }
  });

  it("refuses an agent's change to a file there History doesn't have", async () => {
    const f = await leftOutFixture();
    try {
      const refused = {
        ok: false,
        reason: expect.stringContaining("History cannot record Private/there.md"),
      };
      expect(await f.move("Private/there.md", "out.md")).toMatchObject(refused);
      expect(await f.move("Private", "Elsewhere")).toMatchObject(refused);
      expect(await f.move("notes/a.md", "Private/there.md", named, true)).toMatchObject(refused);
      expect(await f.remove("Private/there.md")).toMatchObject(refused);
      expect(await readFile(join(f.rootPath, "Private/there.md"), "utf8")).toBe("there");
      expect(await readFile(join(f.rootPath, "notes/a.md"), "utf8")).toBe("a");
      await f.settle();
      expect(await f.added(f.seen)).toEqual([]);
    } finally {
      await f.engine().stop();
    }
  });

  it("refuses an agent's move over a folder with such a file in it", async () => {
    const f = await fixture();
    await write(
      f.rootPath,
      ".dohc/files.toml",
      '[[rule]]\npath = "docs/private/**"\ntracked = false\n',
    );
    await write(f.rootPath, "docs/Private/there.md", "there");
    await write(f.rootPath, "notes/a.md", "a");
    const seen = await f.start();
    try {
      expect(await f.move("notes", "docs", named, true)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("History cannot record docs/Private/there.md"),
      });
      expect(await readFile(join(f.rootPath, "docs/Private/there.md"), "utf8")).toBe("there");
      expect(await readFile(join(f.rootPath, "notes/a.md"), "utf8")).toBe("a");
      expect(await f.added(seen)).toEqual([]);
    } finally {
      await f.engine().stop();
    }
  });

  it("lets an agent replace, move and delete a file there History has", async () => {
    const f = await fixture();
    await write(f.rootPath, "Private/kept.md", "kept");
    await write(f.rootPath, "notes/a.md", "a");
    await f.start();
    try {
      await write(
        f.rootPath,
        ".dohc/files.toml",
        '[[rule]]\npath = "private/**"\ntracked = false\n',
      );
      expect(await f.move("notes/a.md", "Private/kept.md", named, true)).toMatchObject({
        ok: true,
      });
      expect(f.markDeleted.mock.calls).toEqual([["notes/a.md"], ["Private/kept.md"]]);
      expect(await readFile(join(f.rootPath, "Private/kept.md"), "utf8")).toBe("a");
      expect(await f.move("Private/kept.md", "Private/moved.md")).toMatchObject({ ok: true });
      expect(await f.remove("Private/moved.md")).toMatchObject({ ok: true });
    } finally {
      await f.engine().stop();
    }
  });

  it("puts a file History has back there when an agent's move fails", async () => {
    const f = await fixture({
      beforeRequest: refusedFor(VERSIONED_METHOD.textRename, "Private/b.txt"),
    });
    await write(f.rootPath, "Private/a.txt", "a");
    await write(f.rootPath, "Private/b.txt", "b");
    await f.start();
    const before = await f.reference("Private/a.txt");
    try {
      await write(
        f.rootPath,
        ".dohc/files.toml",
        '[[rule]]\npath = "private/**"\ntracked = false\n',
      );
      expect(await f.move("Private", "Open")).toMatchObject({ ok: false });
      expect(f.markDeleted).not.toHaveBeenCalled();
      await f.settle();
      expect(await f.reference("Private/a.txt")).toEqual(before);
      expect(await readFile(join(f.rootPath, "Private/a.txt"), "utf8")).toBe("a");
    } finally {
      await f.engine().stop();
    }
  });

  it.each([
    ["notes/a.md", "Private/a.md", "Private/a.md"],
    ["notes", "Private/notes", "Private/notes/a.md"],
  ])("takes a person's move of %s to %s out of History", async (from, to, moved) => {
    const f = await leftOutFixture();
    try {
      await f.moveByHand(from, to);
      await f.settle();
      expect(await readFile(join(f.rootPath, moved), "utf8")).toBe("a");
      expect((await f.added(f.seen)).map(({ operation, path }) => [operation, path])).toEqual([
        ["delete", "notes/a.md"],
      ]);
    } finally {
      await f.engine().stop();
    }
  });
});

describe("a person's delete", () => {
  const unreadableBuild = (request: Request) => {
    if (request.method === "capture.hold") faults.readdir = (path) => path.endsWith(`${sep}build`);
  };

  it("trashes a mixed folder whole, never following a link or reading a folder History excludes", async () => {
    const f = await fixture({ beforeRequest: unreadableBuild });
    const external = await createTestScratch("dohc-delete-excluded-link-");
    await write(external, "kept.txt", "outside");
    await write(
      f.rootPath,
      ".dohc/files.toml",
      '[[rule]]\npath = "tasks/build/**"\ntracked = false\n',
    );
    await write(f.rootPath, "tasks/hand.md", "# Hand made\n");
    await write(f.rootPath, "tasks/.env", "SECRET=kept private");
    await write(f.rootPath, "tasks/node_modules/pkg.js", "excluded");
    await write(f.rootPath, "tasks/build/out.js", "built");
    await symlink(
      external,
      join(f.rootPath, "tasks/link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const seen = await f.start();
    try {
      expect(await f.removeByHand("tasks")).toMatchObject({
        trashed: true,
        undo: {
          available: false,
          reason: expect.stringContaining(
            "tasks/.env skipped the trash because it holds secrets. Restore it in History",
          ),
        },
      });
      expect(f.trashItem.mock.calls).toEqual([[join(f.rootPath, "tasks")]]);
      expect(await readFile(join(f.systemTrash, "tasks", "build", "out.js"), "utf8")).toBe("built");
      expect(existsSync(join(f.systemTrash, "tasks", ".env"))).toBe(false);
      expect((await lstat(join(f.systemTrash, "tasks", "link"))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(external, "kept.txt"), "utf8")).toBe("outside");
      expect(existsSync(join(f.rootPath, "tasks"))).toBe(false);
      expect((await f.rows()).filter((row) => !seen.has(row.id))).toMatchObject([
        { operation: "delete", path: "tasks/hand.md", authors: [person] },
      ]);
    } finally {
      delete faults.readdir;
      await f.engine().stop();
    }
  });
});

// The workspace trash is in `.dohc/local`, which only the engine's open
// prepares. A change that would put something there before then moves nothing.
describe("before the workspace's open prepares .dohc/local", () => {
  const because = "because the workspace has not finished opening. Try again when it opens.";

  it("refuses an agent's delete and replacing move, and moves nothing", async () => {
    const f = await fixture();
    await write(f.rootPath, "note.txt", "keep me");
    await write(f.rootPath, "source.txt", "source");
    await write(f.rootPath, "dest.txt", "dest");
    await f.start();
    readLocalStateFrom(null);
    expect(await f.remove("note.txt")).toEqual({
      ok: false,
      deleted: [],
      path: "note.txt",
      reason: `dohc did not move note.txt to the workspace trash ${because}`,
    });
    expect(await f.move("source.txt", "dest.txt", named, true)).toMatchObject({
      ok: false,
      reason: `dohc did not move dest.txt to the workspace trash ${because} dohc put everything back.`,
    });
    expect(await readFile(join(f.rootPath, "note.txt"), "utf8")).toBe("keep me");
    expect(await readFile(join(f.rootPath, "source.txt"), "utf8")).toBe("source");
    expect(await readFile(join(f.rootPath, "dest.txt"), "utf8")).toBe("dest");
    expect(f.trashItem).not.toHaveBeenCalled();
    expect(existsSync(join(f.rootPath, ".dohc/local/trash"))).toBe(false);
    await f.engine().stop();
  });
});

describe("History operation admission", () => {
  it("refuses reserved caller IDs at authored write, restore and app-response removal", async () => {
    const f = await fixture();
    await write(f.rootPath, "kept.md", "Before");
    await f.start();
    const id = "dohc-operation:forged";
    try {
      await expect(
        f
          .engine()
          .writeAuthoredFile(join(f.rootPath, "kept.md"), "After", named, { correlationId: id }),
      ).rejects.toThrow("Reserved operation id.");
      await expect(
        f
          .engine()
          .writeAuthoredFile(join(f.rootPath, "kept.md"), "After", named, { requestId: id }),
      ).rejects.toThrow("Reserved operation id.");
      await expect(
        f.engine().tryRestoreFileToBeforeMoment("before", person, {
          expectedHeadMomentId: "head",
          requestId: id,
        }),
      ).rejects.toThrow("Reserved operation id.");
      await expect(
        f.engine().undoAcceptedAppResponse({
          requestId: id,
          acceptanceId: "a",
          objectId: "o",
          momentId: "m",
          publicPrincipalId: "p",
          versionId: "main",
          collectionPath: "responses",
          path: "responses/a.md",
          grantId: "g",
        }),
      ).rejects.toThrow("Reserved operation id.");
      expect(await readFile(join(f.rootPath, "kept.md"), "utf8")).toBe("Before");
    } finally {
      await f.engine().stop();
    }
  });
});
