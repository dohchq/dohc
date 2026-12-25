import { ENGINE_STORE_BACKUP_DIR } from "../ipc/bridgeConstants";
import { mkdir, readFile, readdir, rename, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  completePendingEngineStoreMove,
  moveEngineStoreAside,
  rebuildEngineStoreRequest,
  withEngineStoreRecoveredUnderEngineStoreLock,
} from "./engineStoreRebuild";
import { createTestScratch } from "./testTemp";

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

  it("refuses a completed backup and leaves both stores untouched", async () => {
    await seedStore({ "engine.db": "refused-store" });
    await mkdir(backupDir);
    await writeFile(join(backupDir, "engine.db"), "earlier-backup");
    await writeFile(join(backupDir, "MOVE_COMPLETE"), "");

    await expect(moveEngineStoreAside(root)).resolves.toBe("backup-exists");

    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    expect(await readFile(join(backupDir, "engine.db"), "utf8")).toBe("earlier-backup");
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
