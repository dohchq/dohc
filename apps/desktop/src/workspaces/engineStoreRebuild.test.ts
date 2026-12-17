import { ENGINE_STORE_BACKUP_DIR } from "../ipc/bridgeConstants";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  completePendingEngineStoreMove,
  moveEngineStoreAside,
  rebuildEngineStoreRequest,
  withEngineStoreRecoveredUnderEngineStoreLock,
} from "./engineStoreRebuild";
import { runInKeyedLane } from "../keyedLane";
import { createInMemoryWorkspaceActivity as createWorkspaceActivity } from "./workspaceActivity.testSupport";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";

let root: string;
let engineDir: string;
let backupDir: string;

interface TestMoveManifest {
  files: Array<{ name: string; size: number; mtimeMs: number }>;
}

beforeEach(async () => {
  root = join(await createTestScratch("dohc-rebuild-"), "workspace");
  engineDir = join(root, ".dohc", "engine");
  backupDir = join(root, ENGINE_STORE_BACKUP_DIR);
  await mkdir(engineDir, { recursive: true });
});

async function seedStore(files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(engineDir, name), content);
  }
}

async function writeMoveManifest(names: string[]): Promise<void> {
  const files = await Promise.all(
    names.map(async (name) => {
      const metadata = await stat(join(engineDir, name));
      return { name, size: metadata.size, mtimeMs: metadata.mtimeMs };
    }),
  );
  await writeFile(join(backupDir, "MOVE_IN_PROGRESS"), JSON.stringify({ files }));
}

async function readMoveManifest(): Promise<TestMoveManifest> {
  return JSON.parse(
    await readFile(join(backupDir, "MOVE_IN_PROGRESS"), "utf8"),
  ) as TestMoveManifest;
}

async function expectCompleteStore(): Promise<void> {
  expect((await readdir(backupDir)).sort()).toEqual([
    "MOVE_COMPLETE",
    "engine.db",
    "engine.db-journal",
    "engine.db-shm",
    "engine.db-wal",
  ]);
  expect(await readFile(join(backupDir, "engine.db"), "utf8")).toBe("refused-store");
  expect(await readFile(join(backupDir, "engine.db-journal"), "utf8")).toBe("journal");
  expect(await readFile(join(backupDir, "engine.db-wal"), "utf8")).toBe("wal");
  expect(await readFile(join(backupDir, "engine.db-shm"), "utf8")).toBe("shm");
}

function mockRebuildGate() {
  return { begin: vi.fn(), end: vi.fn() };
}

describe("moveEngineStoreAside", () => {
  it("moves only the database and its sidecars into a completed backup", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
      ROOT_BINDING: "token",
    });

    await expect(moveEngineStoreAside(root)).resolves.toBe("moved");

    await expectCompleteStore();
    expect((await readdir(engineDir)).sort()).toEqual(["ROOT_BINDING", "pre-v2-backup"]);
  });

  it("publishes a complete manifest before moving any store file", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    let renames = 0;

    await expect(
      moveEngineStoreAside(root, {
        rename: async (from, to) => {
          renames += 1;
          await rename(from, to);
          if (renames === 1) {
            expect(from).toBe(join(backupDir, "MOVE_IN_PROGRESS.tmp"));
            expect(to).toBe(join(backupDir, "MOVE_IN_PROGRESS"));
            expect((await readMoveManifest()).files.map(({ name }) => name)).toEqual([
              "engine.db-shm",
              "engine.db-wal",
              "engine.db-journal",
              "engine.db",
            ]);
          }
        },
      }),
    ).resolves.toBe("moved");

    expect(renames).toBe(6);
    await expectCompleteStore();
  });

  it("flushes the backup before the engine directory and the completion marker before returning", async () => {
    await seedStore({ "engine.db": "refused-store" });
    const events: string[] = [];

    const outcome = await moveEngineStoreAside(root, {
      rename: async (from, to) => {
        await rename(from, to);
        events.push(`rename:${from}->${to}`);
      },
      syncDirectory: async (path) => {
        events.push(`sync:${path}`);
      },
    });
    events.push(`return:${outcome}`);

    expect(events).toEqual([
      `rename:${join(backupDir, "MOVE_IN_PROGRESS.tmp")}->${join(backupDir, "MOVE_IN_PROGRESS")}`,
      `sync:${backupDir}`,
      `sync:${engineDir}`,
      `rename:${join(engineDir, "engine.db")}->${join(backupDir, "engine.db")}`,
      `sync:${backupDir}`,
      `sync:${engineDir}`,
      `rename:${join(backupDir, "MOVE_IN_PROGRESS")}->${join(backupDir, "MOVE_COMPLETE")}`,
      `sync:${backupDir}`,
      "return:moved",
    ]);
  });

  it("refuses a completed backup and leaves both stores untouched", async () => {
    await seedStore({ "engine.db": "refused-store" });
    await mkdir(backupDir);
    await writeFile(join(backupDir, "engine.db"), "earlier-backup");
    await writeFile(join(backupDir, "MOVE_COMPLETE"), "");

    await expect(moveEngineStoreAside(root)).resolves.toBe("backup-exists");

    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    expect(await readFile(join(backupDir, "engine.db"), "utf8")).toBe("earlier-backup");
  });

  it("refuses a symlink at the backup path without following it", async () => {
    await seedStore({ "engine.db": "refused-store" });
    const target = join(root, "other-backup");
    await mkdir(target);
    await writeFile(join(target, "sentinel"), "untouched");
    await symlink(target, backupDir, process.platform === "win32" ? "junction" : "dir");
    await writeMoveManifest(["engine.db"]);
    const marker = await readFile(join(target, "MOVE_IN_PROGRESS"), "utf8");

    await expect(moveEngineStoreAside(root)).resolves.toBe("backup-exists");

    expect((await lstat(backupDir)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(target, "sentinel"), "utf8")).toBe("untouched");
    expect(await readFile(join(target, "MOVE_IN_PROGRESS"), "utf8")).toBe(marker);
    expect((await readdir(target)).sort()).toEqual(["MOVE_IN_PROGRESS", "sentinel"]);
    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    expect((await readdir(engineDir)).sort()).toEqual(["engine.db", "pre-v2-backup"]);
  });

  it("resumes after a crash moved only SHM", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    let renames = 0;
    await expect(
      moveEngineStoreAside(root, {
        rename: async (from, to) => {
          renames += 1;
          if (renames === 3) throw new Error("host crash");
          await rename(from, to);
        },
      }),
    ).rejects.toThrow("host crash");
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_IN_PROGRESS", "engine.db-shm"]);
    const manifest = await readMoveManifest();
    expect(manifest.files.map(({ name }) => name)).toEqual([
      "engine.db-shm",
      "engine.db-wal",
      "engine.db-journal",
      "engine.db",
    ]);
    expect(manifest.files.every(({ size }) => Number.isFinite(size))).toBe(true);
    expect(manifest.files.every(({ mtimeMs }) => Number.isFinite(mtimeMs))).toBe(true);

    await expect(moveEngineStoreAside(root)).resolves.toBe("moved");

    await expectCompleteStore();
  });

  it("keeps a partial backup when a resumed move fails", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db-shm", "engine.db-wal", "engine.db-journal", "engine.db"]);
    await rename(join(engineDir, "engine.db-shm"), join(backupDir, "engine.db-shm"));

    await expect(
      moveEngineStoreAside(root, {
        rename: async () => {
          throw new Error("host crash");
        },
      }),
    ).rejects.toThrow("host crash");

    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_IN_PROGRESS", "engine.db-shm"]);
  });

  it("completes a move after the database rename crashes before the marker rename", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    let renames = 0;
    await expect(
      moveEngineStoreAside(root, {
        rename: async (from, to) => {
          renames += 1;
          if (renames === 6) throw new Error("host crash");
          await rename(from, to);
        },
      }),
    ).rejects.toThrow("host crash");
    expect(await readdir(engineDir)).toEqual(["pre-v2-backup"]);
    expect((await readdir(backupDir)).sort()).toEqual([
      "MOVE_IN_PROGRESS",
      "engine.db",
      "engine.db-journal",
      "engine.db-shm",
      "engine.db-wal",
    ]);

    await completePendingEngineStoreMove(root);

    await expectCompleteStore();
  });

  it("says a workspace folder it can't read is unreadable, not that a rebuild failed", async () => {
    const denied = Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" });
    const begin = vi.fn();
    const failure = await completePendingEngineStoreMove(root, {
      lstat: async () => {
        throw denied;
      },
      rebuildGate: { begin, end: vi.fn() },
    }).catch((error: unknown) => error);
    expect(failure).toBe(denied);
    expect(begin).not.toHaveBeenCalled();
  });

  it("preserves a good source duplicate when the backup copy drifted", async () => {
    await seedStore({ "engine.db": "refused-store" });
    const capturedTime = new Date("2025-01-02T03:04:05.000Z");
    const source = join(engineDir, "engine.db");
    const destination = join(backupDir, "engine.db");
    await utimes(source, capturedTime, capturedTime);
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db"]);
    await rename(source, destination);
    await writeFile(source, "refused-store");
    await utimes(source, capturedTime, capturedTime);
    await writeFile(destination, "corrupt-backup-copy-with-a-different-size");
    const sourceContents = await readFile(source, "utf8");
    const backupContents = await readFile(destination, "utf8");

    await expect(completePendingEngineStoreMove(root)).rejects.toMatchObject({
      name: "EngineStoreRecoveryFailedError",
      cause: expect.objectContaining({
        name: "EngineStoreManifestDriftError",
        message: expect.stringContaining(destination),
      }),
    });

    expect(await readFile(source, "utf8")).toBe(sourceContents);
    expect(await readFile(destination, "utf8")).toBe(backupContents);
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_IN_PROGRESS", "engine.db"]);
  });

  it("recovers a pending move before a dispatch-scoped capture can open a new store", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db-shm", "engine.db-wal", "engine.db-journal", "engine.db"]);
    await rename(join(engineDir, "engine.db-shm"), join(backupDir, "engine.db-shm"));
    const workspace = { workspaceId: "workspace", rootPath: root };
    const openScopedCapture = vi.fn(async () => {
      expect((await readdir(backupDir)).sort()).toEqual([
        "MOVE_COMPLETE",
        "engine.db",
        "engine.db-journal",
        "engine.db-shm",
        "engine.db-wal",
      ]);
      expect((await readdir(engineDir)).sort()).toEqual(["pre-v2-backup"]);
      await writeFile(join(engineDir, "engine.db"), "rebuilt-store");
      return true;
    });

    await expect(
      withEngineStoreRecoveredUnderEngineStoreLock(workspace, openScopedCapture),
    ).resolves.toBe(true);

    expect(openScopedCapture).toHaveBeenCalledOnce();
    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("rebuilt-store");
    expect(await readFile(join(backupDir, "engine.db"), "utf8")).toBe("refused-store");
  });

  it("holds the workspace lock through an ordinary activity open before rebuilding", async () => {
    const locks = new Map<string, Promise<void>>();
    const workspace = {
      workspaceId: "workspace",
      rootPath: root,
      attachmentId: Symbol("test-workspace-attachment"),
      kind: "personal" as const,
      mode: "local-first" as const,
    };
    const openReachedCapture = deferred();
    const finishOpen = deferred();
    const order: string[] = [];
    let captureBuilds = 0;
    const activity = createWorkspaceActivity(() => {}, {
      captureFor: async () => {
        captureBuilds += 1;
        order.push(`activity.open:${captureBuilds}:start`);
        if (captureBuilds === 1) {
          openReachedCapture.resolve();
          await finishOpen.promise;
        }
        order.push(`activity.open:${captureBuilds}:end`);
        return { capture: null, shareView: false };
      },
    });
    const ordinaryOpen = runInKeyedLane(locks, workspace.workspaceId, () =>
      withEngineStoreRecoveredUnderEngineStoreLock(workspace, async () => {
        const result = await activity.open(workspace);
        order.push("ordinary-open-finished");
        return result;
      }),
    );
    await openReachedCapture.promise;

    const closeActivity = vi.fn(async () => {
      order.push("rebuild-close");
      await activity.close(workspace.workspaceId);
    });
    const rebuild = runInKeyedLane(locks, workspace.workspaceId, () =>
      rebuildEngineStoreRequest(root, {
        isStoreRefused: () => true,
        hasActiveAgentRun: () => activity.hasAgentRun(workspace.workspaceId),
        previousResult: () => undefined,
        rememberResult: vi.fn(),
        closeActivity,
        probeStoreRefusal: async () => "foreign-database",
        moveStoreAside: async () => {
          order.push("rebuild-move");
          return "moved";
        },
        reopenActivity: () =>
          withEngineStoreRecoveredUnderEngineStoreLock(workspace, async () => {
            await activity.open(workspace);
            order.push("rebuild-reopen-finished");
          }),
        rebuildGate: mockRebuildGate(),
      }),
    );

    await Promise.resolve();
    finishOpen.resolve();
    await ordinaryOpen;
    await expect(rebuild).resolves.toEqual({
      outcome: "moved",
    });

    expect(order).toEqual([
      "activity.open:1:start",
      "activity.open:1:end",
      "ordinary-open-finished",
      "rebuild-close",
      "rebuild-move",
      "activity.open:2:start",
      "activity.open:2:end",
      "rebuild-reopen-finished",
    ]);
    await activity.stopAll();
  });
});

describe("rebuildEngineStoreRequest", () => {
  function deps(overrides: Partial<Parameters<typeof rebuildEngineStoreRequest>[1]> = {}) {
    return {
      isStoreRefused: () => true,
      hasActiveAgentRun: () => false,
      previousResult: () => undefined,
      rememberResult: vi.fn(),
      probeStoreRefusal: vi.fn(async () => "foreign-database" as const),
      closeActivity: vi.fn(async () => undefined),
      reopenActivity: vi.fn(async () => undefined),
      moveStoreAside: vi.fn(async () => "moved" as const),
      rebuildGate: mockRebuildGate(),
      ...overrides,
    };
  }

  it("refuses a healthy fresh probe despite a completed prior backup", async () => {
    await mkdir(backupDir);
    await writeFile(join(backupDir, "MOVE_COMPLETE"), "");
    const d = deps({ probeStoreRefusal: vi.fn(async () => null) });

    await expect(rebuildEngineStoreRequest(root, d)).rejects.toMatchObject({
      name: "EngineStoreRebuildRequestError",
      reason: "not-refused",
    });

    expect(d.closeActivity).toHaveBeenCalledOnce();
    expect(d.moveStoreAside).not.toHaveBeenCalled();
    expect(d.reopenActivity).toHaveBeenCalledOnce();
    expect(d.rebuildGate.begin).not.toHaveBeenCalled();
    expect(d.rebuildGate.end).toHaveBeenCalledOnce();
  });

  it("preserves a completed move when reopening fails", async () => {
    const reopenError = new Error("daemon did not come back");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps({
      reopenActivity: vi.fn(async () => {
        throw reopenError;
      }),
    });

    await expect(rebuildEngineStoreRequest(root, d)).resolves.toEqual({
      outcome: "moved",
      reopenFailed: "dohc could not finish rebuilding this workspace's data store.",
    });
    expect(consoleError).toHaveBeenCalledWith(
      "The engine store could not reopen after the rebuild.",
      reopenError,
    );
    consoleError.mockRestore();
  });

  it("moves once and shares the result between concurrent rebuild requests", async () => {
    await seedStore({ "engine.db": "refused-store" });
    const locks = new Map<string, Promise<void>>();
    const results = new Map<string, Awaited<ReturnType<typeof rebuildEngineStoreRequest>>>();
    let refused = true;
    const probeStoreRefusal = vi.fn(async () => "foreign-database" as const);
    const moveStoreAside = vi.fn(moveEngineStoreAside);
    const closeActivity = vi.fn(async () => undefined);
    const reopenActivity = vi.fn(async () => {
      refused = false;
    });
    const request = () =>
      runInKeyedLane(locks, "workspace", () =>
        rebuildEngineStoreRequest(root, {
          isStoreRefused: () => refused,
          hasActiveAgentRun: () => false,
          previousResult: () => results.get("workspace"),
          rememberResult: (result) => results.set("workspace", result),
          closeActivity,
          probeStoreRefusal,
          moveStoreAside,
          reopenActivity,
          rebuildGate: mockRebuildGate(),
        }),
      );

    await expect(Promise.all([request(), request()])).resolves.toEqual([
      { outcome: "moved" },
      { outcome: "moved" },
    ]);

    expect(moveStoreAside).toHaveBeenCalledOnce();
    expect(closeActivity).toHaveBeenCalledOnce();
    expect(probeStoreRefusal).toHaveBeenCalledOnce();
    expect(reopenActivity).toHaveBeenCalledOnce();
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_COMPLETE", "engine.db"]);
  });

  it("refuses an active agent run before closing or moving the store", async () => {
    const closeActivity = vi.fn(async () => undefined);
    const moveStoreAside = vi.fn(async () => "moved" as const);
    const reopenActivity = vi.fn(async () => undefined);

    await expect(
      rebuildEngineStoreRequest(root, {
        isStoreRefused: () => true,
        hasActiveAgentRun: () => true,
        previousResult: () => undefined,
        rememberResult: vi.fn(),
        closeActivity,
        probeStoreRefusal: vi.fn(async () => "foreign-database" as const),
        moveStoreAside,
        reopenActivity,
        rebuildGate: mockRebuildGate(),
      }),
    ).rejects.toThrow(
      "An agent is working in this workspace. Wait for it to finish, then try again.",
    );

    expect(closeActivity).not.toHaveBeenCalled();
    expect(moveStoreAside).not.toHaveBeenCalled();
    expect(reopenActivity).not.toHaveBeenCalled();
  });
});
