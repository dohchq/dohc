import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  backupRelayDeployment,
  checkRelayBackup,
  restoreRelayDeployment,
} from "./relayDeploymentRecovery";
import { initializeRelayDeployment, openRelayDeployment } from "./relayDeployment";
import { relayDatasetBlobDirectory } from "./relaySnapshot";
import { datasetBlobPath } from "@dohc/app-backend-runtime/dataset-blobs";
import { createDeviceHostCredential } from "./deviceHostCredential";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dohc-relay-recovery-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const input = {
    configPath: join(root, "control", "deployment.json"),
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  };
  initializeRelayDeployment(input);
  return { ...input, root };
}
function continuity(path: string) {
  const db = new DatabaseSync(join(path, "continuity.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM continuity").get();
  } finally {
    db.close();
  }
}

describe("relay recovery snapshots", () => {
  it("backs up the Collection files its database names, and refuses a backup missing one or holding a changed one", async () => {
    const f = fixture(),
      backup = join(f.root, "backup"),
      live = openRelayDeployment(f.configPath),
      bytes = Buffer.from("%PDF-receipt"),
      sha = createHash("sha256").update(bytes).digest("hex"),
      stored = datasetBlobPath(relayDatasetBlobDirectory(f.relayPath), "w", sha);
    try {
      live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      const db = new DatabaseSync(f.relayPath),
        metadata = JSON.stringify({ sha256: sha, byteLength: bytes.length });
      db.exec("CREATE TABLE sync_relay_dataset_files(workspace_id TEXT, metadata TEXT)");
      db.prepare("INSERT INTO sync_relay_dataset_files VALUES ('w',?)").run(metadata);
      // A table from before bytes moved to disk keeps its own, which the relay moves when it starts.
      db.exec(
        "CREATE TABLE sync_relay_dataset_import_files(workspace_id TEXT, metadata TEXT, content BLOB)",
      );
      db.prepare("INSERT INTO sync_relay_dataset_import_files VALUES ('w',?,?)").run(
        JSON.stringify({ sha256: "a".repeat(64), byteLength: 3 }),
        Buffer.from("old"),
      );
      db.close();
      mkdirSync(dirname(stored), { recursive: true });
      writeFileSync(stored, bytes);
    } finally {
      live.storage.close();
    }
    await backupRelayDeployment(f.configPath, backup);
    const copy = datasetBlobPath(join(backup, "dataset-blobs"), "w", sha);
    expect(readFileSync(copy)).toEqual(bytes);
    await checkRelayBackup(f.configPath, backup);
    writeFileSync(copy, "%PDF-changed");
    await expect(checkRelayBackup(f.configPath, backup)).rejects.toThrow(/holds changed ones/);
    rmSync(copy);
    await expect(checkRelayBackup(f.configPath, backup)).rejects.toThrow(
      /missing Collection files/,
    );
    await expect(restoreRelayDeployment(f.configPath, backup)).rejects.toThrow(
      /missing Collection files/,
    );
    expect(
      readdirSync(dirname(f.relayPath)).filter((name) => name.startsWith("recovery-")),
    ).toEqual([]);
  });

  it("refuses a cold committed successor until startup settles it", async () => {
    const f = fixture(),
      backup = join(f.root, "backup"),
      live = openRelayDeployment(f.configPath);
    live.storage.workspaces.claim({
      workspaceId: "acknowledged",
      ownerUserId: "owner",
      createdAtMs: 1,
    });
    live.storage.close();
    await backupRelayDeployment(f.configPath, backup);
    const next = openRelayDeployment(f.configPath),
      exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql: string) {
      if (
        sql === "COMMIT" &&
        this.prepare("SELECT 1 FROM sqlite_schema WHERE name='continuity'").get()
      )
        throw new Error("record failed");
      return exec.call(this, sql);
    };
    try {
      expect(() =>
        next.storage.workspaces.claim({
          workspaceId: "committed",
          ownerUserId: "owner",
          createdAtMs: 2,
        }),
      ).toThrow(/record failed/);
    } finally {
      DatabaseSync.prototype.exec = exec;
      next.storage.close();
    }
    expect(existsSync(f.relayPath + "-wal")).toBe(false);
    const before = continuity(f.continuityDirectory);
    await expect(backupRelayDeployment(f.configPath, join(f.root, "unsettled"))).rejects.toThrow(
      /continuity needs settling/,
    );
    await expect(checkRelayBackup(f.configPath, backup)).rejects.toThrow(
      /continuity needs settling/,
    );
    await expect(restoreRelayDeployment(f.configPath, backup)).rejects.toThrow(
      /continuity needs settling/,
    );
    expect(continuity(f.continuityDirectory)).toEqual(before);
    expect(existsSync(join(f.root, "unsettled"))).toBe(false);
    const restarted = openRelayDeployment(f.configPath);
    restarted.storage.close();
    const settled = join(f.root, "settled");
    await backupRelayDeployment(f.configPath, settled);
    await checkRelayBackup(f.configPath, settled);
    await restoreRelayDeployment(f.configPath, settled);
    await expect(checkRelayBackup(f.configPath, backup)).rejects.toThrow(/continuity/);
  });

  it("refuses a permission-only rollback and preserves the current database", async () => {
    const f = fixture(),
      backup = join(f.root, "backup"),
      live = openRelayDeployment(f.configPath);
    const credential = createDeviceHostCredential("host", parseHostEpoch(1));
    expect(live.storage.provisionDeviceHostCredential({ credential, updatedAtMs: 1 }).ok).toBe(
      true,
    );
    live.storage.close();
    await backupRelayDeployment(f.configPath, backup);
    const next = openRelayDeployment(f.configPath);
    expect(
      next.storage.revokeDeviceHostCredential({
        hostId: credential.hostId,
        instanceId: credential.instanceId,
        updatedAtMs: 2,
      }).ok,
    ).toBe(true);
    next.storage.close();
    const bytes = readFileSync(f.relayPath);
    await expect(restoreRelayDeployment(f.configPath, backup)).rejects.toThrow(/continuity/);
    expect(readFileSync(f.relayPath)).toEqual(bytes);
  });

  it.each(["corrupt"])(
    "restores %s storage with leftover SQLite journals",
    async (damage) => {
      const f = fixture(),
        backup = join(f.root, "backup"),
        live = openRelayDeployment(f.configPath);
      live.storage.workspaces.claim({
        workspaceId: "acknowledged",
        ownerUserId: "owner",
        createdAtMs: 1,
      });
      live.storage.close();
      await backupRelayDeployment(f.configPath, backup);
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("./relayDeploymentCrash.fixture.ts", import.meta.url)),
          f.configPath,
          "after-commit",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 45_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.stderr).toBe("");
      expect(child.status).toBe(82);
      expect(existsSync(f.relayPath + "-wal")).toBe(true);
      const wal = readFileSync(f.relayPath + "-wal"),
        shm = readFileSync(f.relayPath + "-shm");
      writeFileSync(f.relayPath + "-journal", "unfinished journal");
      if (damage === "corrupt") writeFileSync(f.relayPath, "damaged database");
      else rmSync(f.relayPath);
      const before = continuity(f.continuityDirectory);
      await expect(backupRelayDeployment(f.configPath, join(f.root, "refused"))).rejects.toThrow(
        /continuity needs settling/,
      );
      await expect(checkRelayBackup(f.configPath, backup)).rejects.toThrow(
        /continuity needs settling/,
      );
      expect(existsSync(join(f.root, "refused"))).toBe(false);
      const result = await restoreRelayDeployment(f.configPath, backup);
      expect(continuity(f.continuityDirectory)).toEqual(before);
      expect(existsSync(join(result.preservedDirectory, "original.sqlite"))).toBe(
        damage === "corrupt",
      );
      if (damage === "corrupt")
        expect(readFileSync(join(result.preservedDirectory, "original.sqlite"), "utf8")).toBe(
          "damaged database",
        );
      expect(readFileSync(join(result.preservedDirectory, "original.sqlite-wal"))).toEqual(wal);
      expect(readFileSync(join(result.preservedDirectory, "original.sqlite-shm"))).toEqual(shm);
      expect(readFileSync(join(result.preservedDirectory, "original.sqlite-journal"), "utf8")).toBe(
        "unfinished journal",
      );
      const reopened = openRelayDeployment(f.configPath);
      try {
        expect(
          reopened.storage.workspaces.claim({
            workspaceId: "acknowledged",
            ownerUserId: "owner",
            createdAtMs: 1,
          }),
        ).toBe("owned");
        expect(
          reopened.storage.workspaces.claim({
            workspaceId: "interrupted",
            ownerUserId: "owner",
            createdAtMs: 2,
          }),
        ).toBe("created");
      } finally {
        reopened.storage.close();
      }
    },
    55_000,
  );

  it("rejects foreign deployment snapshots and protected backup locations", async () => {
    const a = fixture(),
      b = fixture(),
      backup = join(a.root, "backup");
    await backupRelayDeployment(a.configPath, backup);
    await expect(restoreRelayDeployment(b.configPath, backup)).rejects.toThrow(/continuity/);
    await expect(
      backupRelayDeployment(a.configPath, join(a.continuityDirectory, "backup")),
    ).rejects.toThrow(/outside/);
    await expect(
      backupRelayDeployment(a.configPath, join(a.root, "relay", "backup")),
    ).rejects.toThrow(/outside/);
    await expect(
      backupRelayDeployment(a.configPath, join(a.root, "control", "backup")),
    ).rejects.toThrow(/outside/);
  });
});
