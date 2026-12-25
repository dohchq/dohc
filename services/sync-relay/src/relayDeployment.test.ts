import { randomUUID } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { mkdtempSync, rmSync, renameSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { initializeRelayDeployment, openRelayDeployment } from "./relayDeployment";
import { openSyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { renewPhoneAppLaunch } from "./storage/phoneApps";
import { buildRelayFixture } from "../scripts/build.mjs";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "relay-continuity #%-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const input = {
    configPath: join(root, "deployment.json"),
    relayPath: join(root, "volume", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  };
  initializeRelayDeployment(input);
  return { ...input, root };
}
function read(path: string, table: string, bigInts = false) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const query = db.prepare(`SELECT * FROM ${table}`);
    query.setReadBigInts(bigInts);
    return query.get()!;
  } finally {
    db.close();
  }
}

// Each child runs the fixture built once here. Run through tsx, a child compiled the relay's 304
// modules again on every start, about 2.5 s each, and about one start in a few hundred never
// finished. The bundle is built inside this package so that its external packages resolve.
let buildDirectory: string;
let crashFixture: string;
beforeAll(async () => {
  const output = fileURLToPath(new URL("../.output", import.meta.url));
  mkdirSync(output, { recursive: true });
  buildDirectory = mkdtempSync(join(output, "deployment-crash-"));
  crashFixture = join(buildDirectory, "deployment-crash.js");
  await buildRelayFixture(
    fileURLToPath(new URL("./relayDeploymentCrash.fixture.ts", import.meta.url)),
    crashFixture,
  );
}, 30_000);
afterAll(() => {
  if (buildDirectory) rmSync(buildDirectory, { recursive: true, force: true });
});
const CHILD_TIMEOUT_MS = 45_000;

describe("relay deployment continuity", () => {
  it(
    "owns storage and maintenance exclusively and keeps history stable across restart",
    () => {
      const f = fixture(),
        first = openRelayDeployment(f.configPath);
      try {
        expect(() => openRelayDeployment(f.configPath)).toThrow();
        const contender = spawnSync(process.execPath, [crashFixture, f.configPath, "contender"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: CHILD_TIMEOUT_MS,
        });
        expect(contender.error).toBeUndefined();
        expect(contender.status, contender.stderr).toBe(0);
        const missingConfig = spawnSync(
          process.execPath,
          [crashFixture, join(f.root, "missing.json"), "contender"],
          { encoding: "utf8", windowsHide: true, timeout: CHILD_TIMEOUT_MS },
        );
        expect(missingConfig.error).toBeUndefined();
        expect(missingConfig.status).not.toBe(0);
        expect(missingConfig.stderr).toMatch(/ENOENT|no such file/);
        expect(() => openSyncRelayStorage(f.relayPath)).toThrow(/configured relay/);
        expect(
          first.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "u", createdAtMs: 1 }),
        ).toBe("created");
      } finally {
        first.storage.close();
      }
      expect(first.history.reconciled).toBe(false);
      const second = openRelayDeployment(f.configPath);
      try {
        expect(second.history.namespace).toBe(first.history.namespace);
        expect(
          second.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "u", createdAtMs: 1 }),
        ).toBe("owned");
      } finally {
        second.storage.close();
      }
    },
    2 * CHILD_TIMEOUT_MS + 10_000,
  );

  it.each(["older", "same-stamp-foreign-nonce"])("refuses a %s database", (mismatch) => {
    const f = fixture(),
      live = openRelayDeployment(f.configPath);
    live.storage.workspaces.claim({
      workspaceId: "acknowledged",
      ownerUserId: "owner",
      createdAtMs: 1,
    });
    live.storage.close();
    const sidePath = join(f.continuityDirectory, "continuity.sqlite");
    const before = read(sidePath, "continuity"),
      stamp = Number(before.confirmed_stamp);
    const relay = new DatabaseSync(f.relayPath);
    try {
      if (mismatch === "older")
        relay
          .prepare("UPDATE sync_relay_continuity SET stamp=?,previous_nonce=?")
          .run(stamp - 1, before.confirmed_nonce);
      else relay.prepare("UPDATE sync_relay_continuity SET nonce=?").run(randomUUID());
    } finally {
      relay.close();
    }
    const prepare = DatabaseSync.prototype.prepare;
    let checkpointed = false;
    DatabaseSync.prototype.prepare = function (sql: string) {
      if (
        sql === "PRAGMA wal_checkpoint(FULL)" &&
        prepare.call(this, "SELECT 1 FROM sqlite_schema WHERE name='sync_relay_continuity'").get()
      )
        checkpointed = true;
      return prepare.call(this, sql);
    };
    try {
      expect(() => openRelayDeployment(f.configPath)).toThrow(/continuity/);
    } finally {
      DatabaseSync.prototype.prepare = prepare;
    }
    expect(checkpointed).toBe(false);
    expect(read(sidePath, "continuity")).toEqual(before);
  });

  it.each(["before-commit", "after-settlement-commit"])(
    "recovers the production interruption at %s without losing acknowledged writes",
    async (boundary) => {
      const f = fixture(),
        live = openRelayDeployment(f.configPath);
      const backupPath = join(f.root, "older.sqlite");
      try {
        live.storage.workspaces.claim({
          workspaceId: "first-acknowledged",
          ownerUserId: "owner",
          createdAtMs: 1,
        });
        const source = new DatabaseSync(f.relayPath, { readOnly: true });
        try {
          await backup(source, backupPath);
        } finally {
          source.close();
        }
        live.storage.workspaces.claim({
          workspaceId: "last-acknowledged",
          ownerUserId: "owner",
          createdAtMs: 2,
        });
      } finally {
        live.storage.close();
      }
      const side = join(f.continuityDirectory, "continuity.sqlite"),
        confirmed = read(side, "continuity");
      const crash = (point: string, status: number) => {
        const child = spawnSync(process.execPath, [crashFixture, f.configPath, point], {
          encoding: "utf8",
          windowsHide: true,
          timeout: CHILD_TIMEOUT_MS,
        });
        expect(child.error).toBeUndefined();
        expect(child.stderr).toBe("");
        expect(child.status).toBe(status);
      };
      crash(
        boundary === "before-commit" ? boundary : "after-commit",
        boundary === "before-commit" ? 81 : 82,
      );
      expect(read(side, "continuity")).toEqual(confirmed);
      if (boundary !== "before-commit" && boundary !== "after-commit") {
        crash(
          boundary,
          {
            "before-checkpoint": 83,
            "after-checkpoint": 84,
            "before-settlement-commit": 85,
            "after-settlement-commit": 86,
          }[boundary]!,
        );
      }
      const beforeRefusal = read(side, "continuity");
      for (const suffix of ["", "-wal", "-shm"])
        if (existsSync(f.relayPath + suffix))
          renameSync(f.relayPath + suffix, f.relayPath + suffix + ".crashed");
      copyFileSync(backupPath, f.relayPath);
      try {
        expect(() => openRelayDeployment(f.configPath)).toThrow(/continuity/);
        expect(read(side, "continuity")).toEqual(beforeRefusal);
      } finally {
        for (const suffix of ["", "-wal", "-shm"]) {
          if (existsSync(f.relayPath + suffix)) rmSync(f.relayPath + suffix);
          if (existsSync(f.relayPath + suffix + ".crashed"))
            renameSync(f.relayPath + suffix + ".crashed", f.relayPath + suffix);
        }
      }
      const restarted = openRelayDeployment(f.configPath);
      try {
        expect(
          restarted.storage.workspaces.claim({
            workspaceId: "first-acknowledged",
            ownerUserId: "owner",
            createdAtMs: 3,
          }),
        ).toBe("owned");
        expect(
          restarted.storage.workspaces.claim({
            workspaceId: "last-acknowledged",
            ownerUserId: "owner",
            createdAtMs: 3,
          }),
        ).toBe("owned");
        const db = new DatabaseSync(f.relayPath, { readOnly: true });
        try {
          expect(
            Boolean(
              db
                .prepare("SELECT 1 FROM sync_relay_workspaces WHERE workspace_id='interrupted'")
                .get(),
            ),
          ).toBe(boundary !== "before-commit");
        } finally {
          db.close();
        }
        const settled = read(side, "continuity");
        expect(settled.confirmed_stamp).toBe(
          Number(confirmed.confirmed_stamp) + (boundary === "before-commit" ? 0 : 1),
        );
        expect(read(f.relayPath, "sync_relay_continuity")).toMatchObject({
          stamp: settled.confirmed_stamp,
          nonce: settled.confirmed_nonce,
        });
      } finally {
        restarted.storage.close();
      }
      const settled = read(side, "continuity");
      const reopened = openRelayDeployment(f.configPath);
      reopened.storage.close();
      expect(read(side, "continuity")).toEqual(settled);
      for (const suffix of ["", "-wal", "-shm"])
        if (existsSync(f.relayPath + suffix))
          renameSync(f.relayPath + suffix, f.relayPath + suffix + ".preserved");
      copyFileSync(backupPath, f.relayPath);
      expect(() => openRelayDeployment(f.configPath)).toThrow(/continuity/);
      expect(read(side, "continuity")).toEqual(settled);
    },
    2 * CHILD_TIMEOUT_MS + 10_000,
  );
});

describe("a change that is a single statement", () => {
  const SEAL = { workspaceId: "w", webhookId: "webhook-1", signingJson: '{"keyId":"old"}' };
  const HASH = "a".repeat(64);
  const changes: Record<string, (relay: StorageContext, there: boolean) => unknown> = {
    "renewing an open phone app": (relay, there) =>
      renewPhoneAppLaunch(relay, {
        launchHash: there ? HASH : "b".repeat(64),
        nowMs: 1,
        expiresAtMs: 5_000,
      }),
    "sealing a webhook's signing again": (relay, there) =>
      relay.incomingWebhooks.replaceSigningSeal(
        there ? SEAL : { ...SEAL, signingJson: "{}" },
        '{"keyId":"new"}',
      ),
    "sealing a workspace secret again": (relay, there) => {
      const [seal] = relay.listWorkspaceSecretSeals();
      return relay.replaceWorkspaceSecretSeal(there ? seal! : { ...seal!, keyId: "other" }, {
        keyId: "new",
        sealedValue: "sealed again",
      });
    },
    "removing an old webhook delivery": (relay, there) =>
      relay.incomingWebhooks.pruneExpiredDeliveries(there ? 30 * 24 * 60 * 60_000 : 2),
  };
  function prepared() {
    const f = fixture();
    const open = () => {
      const relay = openRelayDeployment(f.configPath).storage as StorageContext;
      // An open database can't be removed on Windows, which would hide why a test failed.
      cleanups.push(() => {
        try {
          relay.close();
        } catch {
          // The test closed it.
        }
      });
      return relay;
    };
    const relay = open();
    relay.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
    relay.tx(() =>
      relay.db.exec(`
        INSERT INTO sync_relay_phone_app_approvals VALUES ('${"c".repeat(32)}', 'owner', 'w', '${HASH}', 1, 1);
        INSERT INTO sync_relay_phone_app_launches
          VALUES ('${HASH}', 'host', '${"c".repeat(32)}', 'owner', 'session', 'w', '${HASH}', 1, 1000);
        INSERT INTO sync_relay_incoming_webhooks (webhook_id, workspace_id, name, collection_path, token_hash,
          created_at_ms, updated_at_ms, storage_bytes, signing_json)
          VALUES ('webhook-1', 'w', 'name', 'Inbox', '${HASH}', 1, 1, 100, '${SEAL.signingJson}');
        INSERT INTO sync_relay_webhook_deliveries (delivery_id, webhook_id, workspace_id, payload_sha256, content_type,
          headers_json, state, created_at_ms, updated_at_ms, settled_at_ms, storage_bytes)
          VALUES ('delivery', 'webhook-1', 'w', '${HASH}', 'text/plain', '{}', 'settled', 1, 1, 1, 100);
        INSERT INTO sync_relay_workspace_secrets
          VALUES ('w', 'name', 'http-header', '[]', 'sealed', 'old', 1, 1, 1, 100);
        INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
          VALUES ('share', 'w', 'owner', '{}', 1);`),
    );
    /** The relay's commit number, which its own record must have too. */
    const number = () => {
      const { stamp } = read(f.relayPath, "sync_relay_continuity");
      const record = read(join(f.continuityDirectory, "continuity.sqlite"), "continuity");
      expect(record.confirmed_stamp).toBe(stamp);
      return Number(stamp);
    };
    return { relay, number, open };
  }

  it.each(Object.entries(changes))(
    "gets a commit number, and none if nothing changed: %s",
    (_, change) => {
      const { relay, number, open } = prepared();
      const before = number();
      expect(Number(change(relay, false))).toBe(0);
      expect(number()).toBe(before);
      expect(Number(change(relay, true))).toBe(1);
      expect(number()).toBe(before + 1);
      relay.close();
      open().close();
      expect(number()).toBe(before + 1);
    },
  );

  it("gets a commit number: labelling a share", () => {
    const { relay, number, open } = prepared();
    const before = number();
    relay.setShareLabels("share", { subjectName: "Trip" }, 2);
    expect(number()).toBe(before + 1);
    relay.close();
    const again = open();
    expect(again.getShareLabels("share", "owner")).toEqual({ subjectName: "Trip" });
    again.close();
    expect(number()).toBe(before + 1);
  });
});
