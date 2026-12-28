import { ENGINE_STORE_BACKUP_DIR } from "../ipc/bridgeConstants";
import { ipcWireError, readError } from "../ipc/errorWords";
import {
  access,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  completePendingEngineStoreMove,
  EngineStorePrivateDraftsError,
  EngineStoreRecoveryFailedError,
  moveEngineStoreAside,
  type PrivateDraftsSurviveRebuild,
  rebuildEngineStoreRequest,
} from "./engineStoreRebuild";
import { createTestScratch } from "./testTemp";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, access: vi.fn(fs.access) };
});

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

describe("a rebuild with private drafts", () => {
  const kept = {
    ROOT_BINDING: "token",
    "private-pull/pull-original_1": "mine",
    "private-witness/1.json": "proof",
  };
  const gate = () => ({ begin: vi.fn(), end: vi.fn() });
  const resume = (
    rebuildGate: ReturnType<typeof gate>,
    privateDraftsSurvive?: PrivateDraftsSurviveRebuild,
  ) => completePendingEngineStoreMove(root, { rebuildGate, privateDraftsSurvive });

  beforeEach(async () => {
    await mkdir(join(engineDir, "private-pull"));
    await mkdir(join(engineDir, "private-witness"));
    await seedStore({ "engine.db": "refused-store", "engine.db-wal": "wal", ...kept });
  });

  async function expectKept(): Promise<void> {
    for (const [name, content] of Object.entries(kept))
      expect(await readFile(join(engineDir, name), "utf8")).toBe(content);
  }

  it("refuses a different private inventory across an interrupted rebuild", async () => {
    const original = "a".repeat(64);
    const changed = "b".repeat(64);
    await expect(
      moveEngineStoreAside(root, {
        privateDraftsSurvive: async (_root, step) => (step === "before-move" ? original : changed),
      }),
    ).rejects.toBeInstanceOf(EngineStorePrivateDraftsError);
    expect(await readdir(backupDir)).toContain("engine.db");
    await expect(resume(gate(), async () => changed)).rejects.toBeInstanceOf(
      EngineStoreRecoveryFailedError,
    );
    await resume(gate(), async () => original);
    expect(await readdir(backupDir)).toContain("MOVE_COMPLETE");
    await expectKept();
  });
  it("moves only the database, and asks before the first move and before it completes", async () => {
    const seen: Array<[string, boolean]> = [];
    const privateDraftsSurvive: PrivateDraftsSurviveRebuild = async (rootPath, step) => {
      expect(rootPath).toBe(root);
      seen.push([step, (await readdir(engineDir)).includes("engine.db")]);
      return true;
    };
    await expect(moveEngineStoreAside(root, { privateDraftsSurvive })).resolves.toBe("moved");
    expect(seen).toEqual([
      ["before-move", true],
      ["before-complete", false],
    ]);
    expect((await readdir(backupDir)).sort()).toEqual([
      "MOVE_COMPLETE",
      "engine.db",
      "engine.db-wal",
    ]);
    await expectKept();
  });

  it.each<[string, PrivateDraftsSurviveRebuild]>([
    ["says no", async () => false],
    ["fails", async () => Promise.reject(new Error("unreadable proof"))],
  ])("moves nothing and leaves no reservation when the check %s", async (_name, check) => {
    await expect(
      moveEngineStoreAside(root, { privateDraftsSurvive: check }),
    ).rejects.toBeInstanceOf(EngineStorePrivateDraftsError);
    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    await expect(stat(backupDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expectKept();
  });

  it("stays unfinished with the gate up until a resumed move is confirmed too", async () => {
    await expect(
      moveEngineStoreAside(root, {
        privateDraftsSurvive: async (_root, step) => step === "before-move",
      }),
    ).rejects.toBeInstanceOf(EngineStorePrivateDraftsError);
    expect(await readdir(backupDir)).toContain("MOVE_IN_PROGRESS");

    const blocked = gate();
    const failure = await resume(blocked, async () => false).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EngineStoreRecoveryFailedError);
    expect((failure as Error).message).toContain("private drafts");
    expect(blocked.begin).toHaveBeenCalledOnce();
    expect(blocked.end).not.toHaveBeenCalled();
    expect(await readdir(backupDir)).toContain("MOVE_IN_PROGRESS");

    const confirmed = gate();
    await resume(confirmed, async () => true);
    expect(confirmed.end).toHaveBeenCalledOnce();
    expect(await readdir(backupDir)).toContain("MOVE_COMPLETE");
    await expectKept();
  });

  it.runIf(process.platform === "win32")("moves nothing while no check is connected", async () => {
    await expect(moveEngineStoreAside(root)).rejects.toBeInstanceOf(EngineStorePrivateDraftsError);
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db", "engine.db-wal"]);
    await expect(resume(gate())).rejects.toBeInstanceOf(EngineStoreRecoveryFailedError);
    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    await expectKept();
  });
});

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

  it("releases the unused backup reservation if the manifest cannot be published", async () => {
    await seedStore({ "engine.db": "refused-store" });
    const failed = new Error("manifest rename failed");
    await expect(
      moveEngineStoreAside(root, {
        rename: async (_, destination) => {
          expect(destination).toBe(join(backupDir, "MOVE_IN_PROGRESS"));
          throw failed;
        },
      }),
    ).rejects.toBe(failed);
    expect(await readdir(engineDir)).toEqual(["engine.db"]);
    expect(await readFile(join(engineDir, "engine.db"), "utf8")).toBe("refused-store");
    await expect(moveEngineStoreAside(root)).resolves.toBe("moved");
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

  it("resumes with the original database hard-linked at both names", async () => {
    await seedStore({ "engine.db": "original" });
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db"]);
    await link(join(engineDir, "engine.db"), join(backupDir, "engine.db"));
    await completePendingEngineStoreMove(root);
    expect(await readFile(join(backupDir, "engine.db"), "utf8")).toBe("original");
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_COMPLETE", "engine.db"]);
    await expect(stat(join(engineDir, "engine.db"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps both copies pending until their bytes agree, even with identical metadata", async () => {
    const source = join(engineDir, "engine.db");
    const backup = join(backupDir, "engine.db");
    const time = new Date("2025-01-02T03:04:05.000Z");
    const original = Buffer.alloc(256 * 1024 + 1, 0xff);
    const damaged = Buffer.from(original);
    damaged[damaged.length - 1] = 0xfe;
    await mkdir(backupDir);
    await writeFile(source, original);
    await utimes(source, time, time);
    await writeMoveManifest(["engine.db"]);
    await writeFile(backup, damaged);
    await utimes(backup, time, time);

    await expect(completePendingEngineStoreMove(root)).rejects.toMatchObject({
      name: "EngineStoreRecoveryFailedError",
      message: expect.stringContaining("engine.db"),
    });
    expect((await readFile(source)).equals(original)).toBe(true);
    expect((await readFile(backup)).equals(damaged)).toBe(true);
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_IN_PROGRESS", "engine.db"]);

    await writeFile(backup, original);
    await utimes(backup, time, time);
    // Interrupt the final comparison after the source leaves its public name.
    let staged = "";
    await expect(
      moveEngineStoreAside(root, {
        rename: async (from, to) => {
          await rename(from, to);
          staged = String(to);
          throw new Error("interrupted after rename");
        },
      }),
    ).rejects.toThrow("interrupted after rename");
    expect(await readdir(backupDir)).toContain("MOVE_IN_PROGRESS");
    await writeFile(staged, damaged);
    await utimes(staged, time, time);
    await expect(completePendingEngineStoreMove(root)).rejects.toThrow("differ");
    expect((await readFile(staged)).equals(damaged)).toBe(true);
    await writeFile(staged, original);
    await utimes(staged, time, time);
    await completePendingEngineStoreMove(root);
    await expect(stat(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(backup)).equals(original)).toBe(true);
    expect((await readdir(backupDir)).sort()).toEqual(["MOVE_COMPLETE", "engine.db"]);
  });

  it("finishes a pending move before the workspace creates a new store", async () => {
    await seedStore({
      "engine.db": "refused-store",
      "engine.db-journal": "journal",
      "engine.db-wal": "wal",
      "engine.db-shm": "shm",
    });
    await mkdir(backupDir);
    await writeMoveManifest(["engine.db-shm", "engine.db-wal", "engine.db-journal", "engine.db"]);
    await rename(join(engineDir, "engine.db-shm"), join(backupDir, "engine.db-shm"));
    await completePendingEngineStoreMove(root);
    expect((await readdir(backupDir)).sort()).toEqual([
      "MOVE_COMPLETE",
      "engine.db",
      "engine.db-journal",
      "engine.db-shm",
      "engine.db-wal",
    ]);
    expect((await readdir(engineDir)).sort()).toEqual(["pre-v2-backup"]);
    await writeFile(join(engineDir, "engine.db"), "rebuilt-store");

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
      rebuildGate: { begin: vi.fn(), end: vi.fn() },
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

  it.each(["missing", "unreadable"])(
    "keeps the move failure and recovery instructions when the completion marker is %s",
    async (marker) => {
      const lookup = Object.assign(new Error("Cannot read completion marker"), { code: "EIO" });
      if (marker === "unreadable") vi.mocked(access).mockRejectedValueOnce(lookup);
      const move = Object.assign(new Error("EBUSY: resource busy or locked, rename 'engine.db'"), {
        code: "EBUSY",
      });
      const recovery = new EngineStoreRecoveryFailedError(new Error("Still busy"));
      const d = deps({
        moveStoreAside: vi.fn().mockRejectedValue(move),
        reopenActivity: vi.fn().mockRejectedValue(recovery),
      });
      const failure = await rebuildEngineStoreRequest(root, d).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        cause: move,
        errors: marker === "unreadable" ? [move, recovery, lookup] : [move, recovery],
        message: expect.stringContaining(recovery.message),
      });
      const wire = new Error(
        `Error invoking remote method 'rebuildEngineStore': ${ipcWireError(failure)}`,
      );
      const { words } = readError(wire);
      expect(words).toContain(recovery.message);
      expect(words).toContain("Another program is using this file or folder.");
      expect(words).not.toContain("engine.db");
      expect(d.rebuildGate.begin).toHaveBeenCalledOnce();
      expect(d.rebuildGate.end).not.toHaveBeenCalled();
      expect(d.rememberResult).not.toHaveBeenCalled();
    },
  );

  it("keeps recovery instructions on a retry blocked by the rebuild gate", async () => {
    const probe = Object.assign(new Error("Still rebuilding"), {
      name: "EngineWorkspaceRebuildingError",
    });
    const recovery = new EngineStoreRecoveryFailedError(new Error("Still busy"));
    const d = deps({
      probeStoreRefusal: vi.fn().mockRejectedValue(probe),
      reopenActivity: vi.fn().mockRejectedValue(recovery),
    });
    const failure = await rebuildEngineStoreRequest(root, d).catch((error: unknown) => error);
    expect(failure).toMatchObject({ cause: probe, errors: [probe, recovery] });
    expect(readError(String(ipcWireError(failure))).words).toBe(recovery.message);
    expect(d.moveStoreAside).not.toHaveBeenCalled();
    expect(d.rebuildGate.end).not.toHaveBeenCalled();
    expect(d.rememberResult).not.toHaveBeenCalled();
  });

  it("only returns a previous result after a healthy probe if activity reopens", async () => {
    const previous = { outcome: "moved" } as const;
    const recovery = new EngineStoreRecoveryFailedError(new Error("Cannot finish the move"));
    const d = deps({
      previousResult: () => previous,
      probeStoreRefusal: async () => null,
      reopenActivity: vi.fn().mockRejectedValueOnce(recovery).mockResolvedValue(undefined),
    });
    await expect(rebuildEngineStoreRequest(root, d)).rejects.toMatchObject({
      cause: { reason: "not-refused" },
      errors: [expect.objectContaining({ reason: "not-refused" }), recovery],
    });
    await expect(rebuildEngineStoreRequest(root, d)).resolves.toBe(previous);
    expect(d.moveStoreAside).not.toHaveBeenCalled();
    expect(d.rememberResult).not.toHaveBeenCalled();
  });

  it("records the move if reopening finishes it after an interrupted rename", async () => {
    await mkdir(backupDir);
    const move = new Error("Interrupted rename");
    const d = deps({
      moveStoreAside: vi.fn().mockRejectedValue(move),
      reopenActivity: () => writeFile(join(backupDir, "MOVE_COMPLETE"), ""),
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(rebuildEngineStoreRequest(root, d)).resolves.toEqual({ outcome: "moved" });
      expect(log).toHaveBeenCalledWith(expect.any(String), move);
      expect(d.rememberResult).toHaveBeenCalledWith({ outcome: "moved" });
      expect(d.rebuildGate.end).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  it("releases the gate when the move fails and ordinary activity cannot reopen", async () => {
    const move = new Error("The store could not move.");
    const reopen = new Error("Activity failed");
    const d = deps({
      moveStoreAside: vi.fn().mockRejectedValue(move),
      reopenActivity: vi.fn().mockRejectedValue(reopen),
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(rebuildEngineStoreRequest(root, d)).rejects.toMatchObject({
        cause: move,
        errors: [move, reopen],
      });
      expect(log).toHaveBeenCalledWith(expect.any(String), reopen);
      expect(d.rebuildGate.end).toHaveBeenCalledOnce();
      expect(d.rememberResult).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("refuses an active agent run before closing or moving the store", async () => {
    const d = deps({ hasActiveAgentRun: () => true });
    await expect(rebuildEngineStoreRequest(root, d)).rejects.toThrow(
      "An agent is working in this workspace. Wait for it to finish, then try again.",
    );

    expect(d.closeActivity).not.toHaveBeenCalled();
    expect(d.moveStoreAside).not.toHaveBeenCalled();
    expect(d.reopenActivity).not.toHaveBeenCalled();
  });
});
