import { LiveHostingRefusal } from "./serviceHostEnrollment";
function refusal(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof LiveHostingRefusal) return error.reason;
    throw error;
  }
  return undefined;
}
import { afterEach, expect, it } from "vitest";
import {
  fixture as ticketFixture,
  binding,
  retainServiceActivation,
  scope,
} from "../liveTickets.test-helper";
import { openSyncRelayStorage, type SyncRelayStorage } from "../storage";
import {
  authorizeServiceHostReplication,
  deriveServiceHostBearer,
  serviceHostReplicationRoute,
} from "../serviceHostCredential";
import {
  type LiveNoteMove,
  serviceHostDocumentEnabled,
  SERVICE_HOST_ENROLLMENTS,
} from "./serviceHostEnrollment";
import { attachLiveJournalHistory, createLiveJournalHistoryAuthority } from "./liveJournalHistory";
import type { StorageContext } from "./context";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const key = { key: new Uint8Array(32).fill(17), namespace: "relay-enrollment-test" };
const document = {
  workspaceId: binding.workspaceId,
  mainVersionId: binding.mainVersionId,
  objectId: binding.objectId,
  lineageClaimId: binding.lineageClaimId,
};
async function fixture(quota?: number) {
  const f = await ticketFixture(quota === undefined ? undefined : { workspaceQuotaBytes: quota });
  cleanups.push(f.close);
  f.storage.claimWorkspaceIdentity({
    workspaceId: scope.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  const input = {
    workspaceId: scope.workspaceId,
    path: binding.currentPath,
    shareId: scope.shareId,
    ownerUserId: "owner-1",
    nowMs: 10,
    guard() {},
  };
  const enroll = (changes = {}) =>
    f.storage.ensureOwnedLiveDocument({ intent: "share", ...input, ...changes });
  const setEnabled = (enabled: false) =>
    f.storage.setServiceHostEnrollmentEnabled({ ...input, enabled, nowMs: 20 });
  const resume = (changes = {}) =>
    f.storage.ensureOwnedLiveDocument({ intent: "owner-resume", ...input, nowMs: 20, ...changes });
  const release = (objectId = binding.objectId) =>
    f.storage.releaseServiceHostEnrollment({ workspaceId: scope.workspaceId, objectId, nowMs: 25 });
  const pause = () => {
    setEnabled(false);
    return release();
  };
  const stop = (changes = {}) => {
    const row = f.storage.setServiceHostEnrollmentEnabled({
      ...input,
      enabled: false,
      retire: true,
      nowMs: 20,
      ...changes,
    });
    if (row)
      f.storage.releaseServiceHostEnrollment({
        workspaceId: row.workspaceId,
        objectId: row.objectId,
        nowMs: 25,
      });
    return row && f.storage.readServiceHostEnrollment(row.workspaceId, row.path);
  };
  const authorize = (bearer: string, changes = {}) =>
    authorizeServiceHostReplication(f.storage, {
      ...key,
      workspaceId: scope.workspaceId,
      bearer,
      method: "GET",
      pathname: `/sync/${scope.workspaceId}/hosted/log`,
      ...changes,
    });
  // Rows only, on one connection, so a test seeding many workspaces can commit them together.
  // The share has an active Edit grant unless `edit` is false.
  function seed(workspaceId: string, objectId: string, path: string, shareId: string, edit = true) {
    f.raw
      .prepare(`INSERT OR IGNORE INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms,replication_epoch,stream_identity,epoch_log_floor)
      VALUES (?,'owner-1',0,'epoch','stream',0)`)
      .run(workspaceId);
    f.raw
      .prepare(`INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
      VALUES (?,?,1,?,'main',?,?,'text',1,1)`)
      .run(workspaceId, objectId, `moment-${objectId}`, path, "b".repeat(64));
    f.raw
      .prepare(
        "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES (?,?,'owner-1',?,0)",
      )
      .run(shareId, workspaceId, JSON.stringify({ paths: ["docs"], versionId: null }));
    if (edit) grant(`${shareId}-edit`, shareId);
  }
  const grant = (grantId: string, shareId: string, access = "edit") =>
    f.raw
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,
    principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id) VALUES (?,?,'user','seeded-reader',NULL,?,1,'active',0,NULL,NULL)`)
      .run(grantId, shareId, access);
  return { ...f, input, enroll, setEnabled, resume, release, pause, stop, authorize, seed, grant };
}

it("retains original document, share and credential across pause, new invitation and reopen", async () => {
  const f = await fixture(),
    first = f.enroll(),
    bearer = deriveServiceHostBearer(first, key);
  expect(first.objectId).toBe(binding.objectId);
  expect(f.authorize(bearer)).toBe("owner-1");
  expect(f.pause()?.enabled).toBe(false);
  expect(f.authorize(bearer)).toBeNull();
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=20 WHERE share_id=?",
    )
    .run(scope.shareId);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) SELECT 'replacement',workspace_id,granter_user_id,selector_json,30 FROM sync_relay_shares WHERE share_id=?",
    )
    .run(scope.shareId);
  f.grant("replacement-edit", "replacement");
  expect(f.enroll({ shareId: "replacement", nowMs: 30 })).toMatchObject({
    enabled: false,
    ownerStop: "pause",
  });
  const resumed = f.resume({ nowMs: 30 });
  expect(resumed).toEqual({
    ...first,
    enabled: true,
    ownerStop: null,
    updatedAtMs: 30,
    ownerDemand: true,
    demandAtMs: 30,
    note: {
      generation: 2,
      state: "starting",
      reason: null,
      cause: null,
      sinceMs: 30,
      changedBy: "person:owner-1",
    },
  });
  expect(deriveServiceHostBearer(resumed, key)).toBe(bearer);
  const reopened = openSyncRelayStorage(f.path, f.config);
  try {
    expect(reopened.listServiceHostEnrollments()).toEqual([resumed]);
  } finally {
    reopened.close();
  }
});

it("refuses foreign owners, foreign or non-covering shares, side versions and noncanonical paths", async () => {
  const f = await fixture();
  expect(() => f.enroll({ ownerUserId: "attacker" })).toThrow("not found");
  for (const path of ["docs/../a.md", "other.md", "docs/data.csv", "docs/missing.md"])
    expect(() => f.enroll({ path })).toThrow();
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(JSON.stringify({ paths: ["docs"], versionId: "branch" }), scope.shareId);
  expect(() => f.enroll()).toThrow("owner edit share");
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
});

it("fences a paused document's admission at once, keeps its credential until its release, and fences owner or epoch changes immediately", async () => {
  const f = await fixture(),
    first = f.enroll(),
    bearer = deriveServiceHostBearer(first, key);
  const enabled = () => serviceHostDocumentEnabled(f.storage as StorageContext, binding);
  expect(enabled()).toBe(true);
  expect(
    f.storage.resolveCurrentLiveDocumentBinding({
      document,
      actor: { kind: "owner", userId: "owner-1" },
    }).kind,
  ).toBe("current");
  expect(f.setEnabled(false)).toMatchObject({ enabled: true, ownerStop: "pause" });
  expect(enabled()).toBe(false);
  expect(f.authorize(bearer)).toBe("owner-1");
  expect(
    f.storage.resolveCurrentLiveDocumentBinding({
      document,
      actor: { kind: "owner", userId: "owner-1" },
    }),
  ).toEqual({ kind: "refused", reason: "host-unavailable" });
  expect(f.release()).toMatchObject({ enabled: false, retired: false, ownerStop: "pause" });
  expect(enabled()).toBe(false);
  expect(f.authorize(bearer)).toBeNull();
  f.resume();
  f.raw
    .prepare("UPDATE sync_relay_workspaces SET owner_user_id='other' WHERE workspace_id=?")
    .run(scope.workspaceId);
  expect(enabled()).toBe(false);
  expect(f.authorize(bearer)).toBeNull();
  f.raw
    .prepare(
      "UPDATE sync_relay_workspaces SET owner_user_id='owner-1',replication_epoch='new-epoch' WHERE workspace_id=?",
    )
    .run(scope.workspaceId);
  expect(enabled()).toBe(false);
  expect(f.authorize(bearer)).toBeNull();
  expect(() => f.enroll()).toThrow("obsolete");
  expect(() => f.resume()).toThrow("obsolete");
  expect(f.setEnabled(false)?.ownerStop).toBe("pause");
});

it("service tokens are workspace, deployment and key bound and never authorize administration", async () => {
  const f = await fixture(),
    bearer = deriveServiceHostBearer(f.enroll(), key);
  expect(
    f.authorize(bearer, { workspaceId: "foreign", pathname: "/sync/foreign/hosted/log" }),
  ).toBeNull();
  expect(f.authorize(bearer, { namespace: "other" })).toBeNull();
  expect(f.authorize(bearer, { key: new Uint8Array(32).fill(18) })).toBeNull();
  expect(f.authorize(`${bearer.slice(0, -1)}!`)).toBeNull();
  for (const suffix of [
    "epoch",
    "shares",
    "presence",
    "key-envelope",
    "maintenance/gc",
    "live-host",
    "log/owner/0/admin",
    "hosted/live-host",
  ]) {
    expect(
      f.authorize(bearer, { pathname: `/sync/${scope.workspaceId}/${suffix}`, method: "POST" }),
    ).toBeNull();
  }
  expect(f.authorize(bearer, { pathname: "/sync/workspaces", method: "POST" })).toBeNull();
  const routes = [
    ["GET", "bootstrap"],
    ["GET", "log"],
    ["POST", "log"],
    ["GET", "log/owner/0"],
    ["GET", `blobs/${"a".repeat(64)}`],
    ["PUT", `blobs/${"a".repeat(64)}`],
    ["POST", "blobs/have"],
  ];
  for (const [method, suffix] of routes) {
    expect(
      f.authorize(bearer, { method, pathname: `/sync/${scope.workspaceId}/hosted/${suffix}` }),
    ).toBe("owner-1");
    expect(
      f.authorize(bearer, { method, pathname: `/sync/${scope.workspaceId}/${suffix}` }),
    ).toBeNull();
  }
  expect(
    serviceHostReplicationRoute({
      workspaceId: scope.workspaceId,
      pathname: `/sync/${scope.workspaceId}/blobs/have`,
      method: "PUT",
    }),
  ).toBe(false);
  expect(
    JSON.stringify(f.raw.prepare(`SELECT * FROM ${SERVICE_HOST_ENROLLMENTS}`).all()),
  ).not.toContain(bearer);
});

it("refuses altered enrollment schema on reopen", async () => {
  const f = await fixture();
  f.enroll();
  f.raw.exec(
    `CREATE TRIGGER unexpected_enrollment_trigger AFTER UPDATE ON ${SERVICE_HOST_ENROLLMENTS} BEGIN SELECT 1; END`,
  );
  expect(() => openSyncRelayStorage(f.path, f.config)).toThrow("constraints are damaged");
});

const V1_SQL = `CREATE TABLE ${SERVICE_HOST_ENROLLMENTS} (
  workspace_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  replication_epoch TEXT NOT NULL,
  stream_identity TEXT NOT NULL,
  credential_nonce TEXT NOT NULL CHECK (length(credential_nonce)=64 AND credential_nonce NOT GLOB '*[^0-9a-f]*'),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1) AND (retired=0 OR enabled=0)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id, object_id),
  UNIQUE (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (share_id) REFERENCES sync_relay_shares(share_id)
) STRICT`;
const V2_SQL = `CREATE TABLE ${SERVICE_HOST_ENROLLMENTS} (
  workspace_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  replication_epoch TEXT NOT NULL,
  stream_identity TEXT NOT NULL,
  owner_stop TEXT CHECK (owner_stop IN ('pause','retire')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1) AND (retired=0 OR enabled=0)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 1 AND 9007199254740991),
  CHECK (enabled=1 OR retired=1 OR owner_stop='pause'),
  PRIMARY KEY (workspace_id, object_id),
  UNIQUE (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (share_id) REFERENCES sync_relay_shares(share_id)
) STRICT`;
function downgradeToV1(
  f: Awaited<ReturnType<typeof fixture>>,
  sql = V1_SQL,
  marker: string | null = "service-host-enrollments-v1",
) {
  f.raw.exec(`BEGIN;
    ALTER TABLE ${SERVICE_HOST_ENROLLMENTS} RENAME TO enrollments_v2;
    ${sql};
    INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,credential_nonce,enabled,retired,created_at_ms,updated_at_ms,accounted_bytes)
      SELECT workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,'${"a".repeat(64)}',enabled,retired,created_at_ms,updated_at_ms,accounted_bytes FROM enrollments_v2;
    DROP TABLE enrollments_v2;
    CREATE INDEX idx_sync_relay_service_host_enrollments_active ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=0;
    CREATE INDEX idx_sync_relay_service_host_enrollments_retired ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=1;
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v2';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v3';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v4';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v5';
    COMMIT;`);
  if (marker)
    f.raw
      .prepare("INSERT INTO sync_relay_migrations (migration_id,completed_at_ms) VALUES (?,1)")
      .run(marker);
}

function downgradeToV2(f: Awaited<ReturnType<typeof fixture>>) {
  f.raw.exec(`BEGIN;
    ALTER TABLE ${SERVICE_HOST_ENROLLMENTS} RENAME TO enrollments_v3;
    ${V2_SQL};
    INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,owner_stop,enabled,retired,created_at_ms,updated_at_ms,accounted_bytes)
      SELECT workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,owner_stop,enabled,retired,created_at_ms,updated_at_ms,accounted_bytes FROM enrollments_v3;
    DROP TABLE enrollments_v3;
    CREATE INDEX idx_sync_relay_service_host_enrollments_active ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=0;
    CREATE INDEX idx_sync_relay_service_host_enrollments_retired ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=1;
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v3';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v4';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v5';
    COMMIT;`);
}

it("migrates v2 enrollments with released rows already drained", async () => {
  const f = await fixture(),
    enrolled = f.enroll();
  f.seed(scope.workspaceId, "paused-object", "docs/paused.md", "paused-share");
  f.seed(scope.workspaceId, "retired-object", "docs/retired.md", "retired-share");
  f.enroll({ path: "docs/paused.md", shareId: "paused-share" });
  f.enroll({ path: "docs/retired.md", shareId: "retired-share" });
  f.storage.setServiceHostEnrollmentEnabled({
    ...f.input,
    path: "docs/paused.md",
    enabled: false,
    nowMs: 20,
  });
  f.release("paused-object");
  f.stop({ path: "docs/retired.md" });
  downgradeToV2(f);
  const reopened = openSyncRelayStorage(f.path, f.config);
  try {
    expect(reopened.readServiceHostEnrollment(scope.workspaceId, enrolled.path)).toMatchObject({
      enabled: true,
      hostDrainedAtMs: null,
    });
    expect(reopened.readServiceHostEnrollment(scope.workspaceId, "docs/paused.md")).toMatchObject({
      enabled: false,
      retired: false,
      hostDrainedAtMs: 25,
    });
    expect(reopened.readServiceHostEnrollment(scope.workspaceId, "docs/retired.md")).toMatchObject({
      enabled: false,
      retired: true,
      hostDrainedAtMs: 25,
    });
    expect(
      f.raw
        .prepare("SELECT migration_id FROM sync_relay_migrations WHERE migration_id=?")
        .get("service-host-enrollments-v3"),
    ).toBeTruthy();
    expect(
      f.raw
        .prepare("SELECT migration_id FROM sync_relay_migrations WHERE migration_id=?")
        .get("service-host-enrollments-v4"),
    ).toBeTruthy();
  } finally {
    reopened.close();
  }
});

const V3_SQL = `CREATE TABLE ${SERVICE_HOST_ENROLLMENTS} (
  workspace_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  replication_epoch TEXT NOT NULL,
  stream_identity TEXT NOT NULL,
  owner_stop TEXT CHECK (owner_stop IN ('pause','retire')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1) AND (retired=0 OR enabled=0)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  host_drained_at_ms INTEGER CHECK (host_drained_at_ms IS NULL OR host_drained_at_ms >= 0),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 1 AND 9007199254740991),
  CHECK (enabled=1 OR retired=1 OR owner_stop='pause'),
  PRIMARY KEY (workspace_id, object_id),
  UNIQUE (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (share_id) REFERENCES sync_relay_shares(share_id)
) STRICT`;
const V3_COLUMNS =
  "workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,owner_stop,enabled,retired,created_at_ms,updated_at_ms,host_drained_at_ms,accounted_bytes";
const V4_COLUMNS =
  "workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,owner_stop,enabled,retired,created_at_ms,updated_at_ms,host_drained_at_ms,owner_demand,demand_at_ms,accounted_bytes";
function downgradeToV3(f: Awaited<ReturnType<typeof fixture>>, sql = V3_SQL) {
  f.raw.exec(`BEGIN;
    ALTER TABLE ${SERVICE_HOST_ENROLLMENTS} RENAME TO enrollments_v4;
    ${sql};
    INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(${V3_COLUMNS}) SELECT ${V3_COLUMNS} FROM enrollments_v4;
    DROP TABLE enrollments_v4;
    CREATE INDEX idx_sync_relay_service_host_enrollments_active ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=0;
    CREATE INDEX idx_sync_relay_service_host_enrollments_retired ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=1;
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v4';
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v5';
    COMMIT;`);
}

it("migrates v3 enrollments with their shares and no hosting demand, and refuses damaged v3 storage", async () => {
  const f = await fixture(),
    damaged = await fixture();
  f.enroll();
  damaged.enroll();
  f.seed(scope.workspaceId, "paused-object", "docs/paused.md", "paused-share");
  f.seed(scope.workspaceId, "retired-object", "docs/retired.md", "retired-share");
  f.enroll({ path: "docs/paused.md", shareId: "paused-share" });
  f.enroll({ path: "docs/retired.md", shareId: "retired-share" });
  f.storage.setServiceHostEnrollmentEnabled({
    ...f.input,
    path: "docs/paused.md",
    enabled: false,
    nowMs: 20,
  });
  f.release("paused-object");
  f.stop({ path: "docs/retired.md" });
  const rows = (db: { prepare(sql: string): { all(): Array<Record<string, unknown>> } }) =>
    db.prepare(`SELECT ${V4_COLUMNS} FROM ${SERVICE_HOST_ENROLLMENTS} ORDER BY path`).all();
  const usage = () =>
    f.raw
      .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id=?")
      .get(scope.workspaceId)!.usage_bytes;
  const before = rows(f.raw),
    charged = usage();
  expect(before.map((row) => [row.path, row.share_id, row.owner_demand, row.demand_at_ms])).toEqual(
    [
      ["docs/a.md", scope.shareId, 0, null],
      ["docs/paused.md", "paused-share", 0, null],
      ["docs/retired.md", "retired-share", 0, null],
    ],
  );
  downgradeToV3(f);
  for (let open = 0; open < 2; open++) {
    const reopened = openSyncRelayStorage(f.path, f.config);
    try {
      const db = (reopened as StorageContext).db;
      expect(rows(db)).toEqual(before);
      expect(
        db
          .prepare(`SELECT name,"notnull" AS required,dflt_value FROM pragma_table_info('${SERVICE_HOST_ENROLLMENTS}')
        WHERE name IN ('share_id','owner_demand','demand_at_ms') ORDER BY cid`)
          .all(),
      ).toEqual([
        { name: "share_id", required: 0, dflt_value: null },
        { name: "owner_demand", required: 1, dflt_value: "0" },
        { name: "demand_at_ms", required: 0, dflt_value: null },
      ]);
      expect(reopened.readServiceHostEnrollment(scope.workspaceId, "docs/a.md")).toMatchObject({
        enabled: true,
        shareId: scope.shareId,
      });
      expect(usage()).toBe(charged);
    } finally {
      reopened.close();
    }
  }
  expect(
    f.raw
      .prepare(
        "SELECT migration_id FROM sync_relay_migrations WHERE migration_id LIKE 'service-host-enrollments-%' ORDER BY migration_id",
      )
      .all()
      .map((row) => row.migration_id),
  ).toEqual([
    "service-host-enrollments-v2",
    "service-host-enrollments-v3",
    "service-host-enrollments-v4",
    "service-host-enrollments-v5",
  ]);
  downgradeToV3(damaged, V3_SQL.replace("STRICT", ""));
  expect(() => openSyncRelayStorage(damaged.path, damaged.config)).toThrow(
    "Service host enrollment storage is damaged.",
  );
});

it("migrates v1 enrollments in place and keeps the enabled document hosted", async () => {
  const f = await fixture(),
    enabled = f.enroll();
  f.seed(scope.workspaceId, "paused-object", "docs/paused.md", "paused-share");
  f.seed(scope.workspaceId, "retired-object", "docs/retired.md", "retired-share");
  f.enroll({ path: "docs/paused.md", shareId: "paused-share" });
  f.enroll({ path: "docs/retired.md", shareId: "retired-share" });
  f.storage.setServiceHostEnrollmentEnabled({
    ...f.input,
    path: "docs/paused.md",
    enabled: false,
    nowMs: 20,
  });
  f.release("paused-object");
  f.stop({ path: "docs/retired.md" });
  const usage = () =>
    f.raw
      .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id=?")
      .get(scope.workspaceId)!.usage_bytes;
  const before = f.raw
      .prepare(
        `SELECT path,enabled,retired,accounted_bytes FROM ${SERVICE_HOST_ENROLLMENTS} ORDER BY path`,
      )
      .all(),
    charged = usage();
  downgradeToV1(f);
  for (let open = 0; open < 2; open++) {
    const reopened = openSyncRelayStorage(f.path, f.config);
    try {
      expect(
        f.raw
          .prepare(
            `SELECT path,enabled,retired,accounted_bytes FROM ${SERVICE_HOST_ENROLLMENTS} ORDER BY path`,
          )
          .all(),
      ).toEqual(before);
      expect(
        reopened
          .listServiceHostEnrollments(scope.workspaceId)
          .map((row) => [row.path, row.enabled, row.ownerStop, row.hostDrainedAtMs]),
      ).toEqual([
        ["docs/a.md", true, null, null],
        ["docs/paused.md", false, "pause", 25],
      ]);
      expect(
        reopened
          .listRetiredServiceHostEnrollments(scope.workspaceId)
          .documents.map((row) => [row.path, row.ownerStop, row.hostDrainedAtMs]),
      ).toEqual([["docs/retired.md", "retire", 25]]);
      expect(reopened.hasKeptServiceHostEnrollment(scope.workspaceId, "docs/retired.md")).toBe(
        true,
      );
      expect(serviceHostDocumentEnabled(reopened as StorageContext, binding)).toBe(true);
      expect(
        authorizeServiceHostReplication(reopened, {
          ...key,
          workspaceId: scope.workspaceId,
          bearer: deriveServiceHostBearer(enabled, key),
          method: "GET",
          pathname: `/sync/${scope.workspaceId}/hosted/log`,
        }),
      ).toBe("owner-1");
      expect(usage()).toBe(charged);
    } finally {
      reopened.close();
    }
  }
  expect(
    f.raw
      .prepare(
        "SELECT migration_id FROM sync_relay_migrations WHERE migration_id LIKE 'service-host-enrollments-%' ORDER BY migration_id",
      )
      .all()
      .map((row) => row.migration_id),
  ).toEqual([
    "service-host-enrollments-v1",
    "service-host-enrollments-v2",
    "service-host-enrollments-v3",
    "service-host-enrollments-v4",
    "service-host-enrollments-v5",
  ]);
});

// Proves: live admission needs an Edit grant of the enrollment's owner that
// covers its path, as its departure does. Deleting the last one refuses the
// owner's binding at once, though the enrollment stays enabled until its
// release. Another covering Edit grant keeps it current, and Stop fences it either way.
it("refuses a document's live binding once no Edit grant of its owner covers it, and keeps Stop's fence", async () => {
  const f = await fixture(),
    enrolled = f.enroll();
  const owner = () =>
    f.storage.resolveCurrentLiveDocumentBinding({
      document,
      actor: { kind: "owner", userId: "owner-1" },
    });
  const enabled = () => serviceHostDocumentEnabled(f.storage as StorageContext, binding);
  const refused = { kind: "refused", reason: "host-unavailable" };
  expect(owner().kind).toBe("current");
  expect(f.storage.revokeShare(scope.shareId, 30)).toBe(true);
  expect(f.storage.readServiceHostEnrollment(scope.workspaceId, enrolled.path)).toMatchObject({
    enabled: true,
    retired: false,
  });
  expect(enabled()).toBe(false);
  expect(owner()).toEqual(refused);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES ('overlap',?,'owner-1',?,0),('foreign',?,'other',?,0)",
    )
    .run(
      scope.workspaceId,
      JSON.stringify({ paths: ["docs"], versionId: null }),
      scope.workspaceId,
      JSON.stringify({ paths: ["docs"], versionId: null }),
    );
  f.raw
    .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES ('overlap-grant','overlap','user','reader',NULL,'view',1,'active',0,NULL,NULL),('foreign-grant','foreign','user','reader',NULL,'edit',1,'active',0,NULL,NULL)`)
    .run();
  expect(owner()).toEqual(refused);
  f.raw
    .prepare("UPDATE sync_relay_share_grants SET access='edit' WHERE grant_id='overlap-grant'")
    .run();
  expect(enabled()).toBe(true);
  expect(owner().kind).toBe("current");
  f.stop();
  expect(enabled()).toBe(false);
  expect(owner()).toEqual(refused);
});

// The relay's live-editing history, which the relay attaches as it starts.
const withHistory = <T extends SyncRelayStorage>(storage: T): T => {
  attachLiveJournalHistory(
    storage as unknown as StorageContext,
    createLiveJournalHistoryAuthority({ namespace: key.namespace, reconciled: true }),
  );
  return storage;
};

// The owner's open of the fixture's document, as their desktop sends it, and the refusal it answers.
const ownerOpen = (f: Awaited<ReturnType<typeof fixture>>, nowMs = 30) =>
  f.storage.ensureOwnedLiveDocument({ intent: "owner-open", ...f.input, nowMs });

type Fixture = Awaited<ReturnType<typeof fixture>>;

const V4_SQL = `CREATE TABLE ${SERVICE_HOST_ENROLLMENTS} (
  workspace_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  path TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  share_id TEXT,
  replication_epoch TEXT NOT NULL,
  stream_identity TEXT NOT NULL,
  owner_stop TEXT CHECK (owner_stop IN ('pause','retire')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1) AND (retired=0 OR enabled=0)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  host_drained_at_ms INTEGER CHECK (host_drained_at_ms IS NULL OR host_drained_at_ms >= 0),
  owner_demand INTEGER NOT NULL DEFAULT 0 CHECK (owner_demand IN (0,1)),
  demand_at_ms INTEGER CHECK (demand_at_ms IS NULL OR demand_at_ms >= 0),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 1 AND 9007199254740991),
  CHECK (enabled=1 OR retired=1 OR owner_stop='pause'),
  PRIMARY KEY (workspace_id, object_id),
  UNIQUE (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (share_id) REFERENCES sync_relay_shares(share_id)
) STRICT`;
function downgradeToV4(f: Fixture) {
  f.raw.exec(`BEGIN;
    ALTER TABLE ${SERVICE_HOST_ENROLLMENTS} RENAME TO enrollments_v5;
    ${V4_SQL};
    INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(${V4_COLUMNS}) SELECT ${V4_COLUMNS} FROM enrollments_v5;
    DROP TABLE enrollments_v5;
    CREATE INDEX idx_sync_relay_service_host_enrollments_active ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=0;
    CREATE INDEX idx_sync_relay_service_host_enrollments_retired ON ${SERVICE_HOST_ENROLLMENTS}(workspace_id,path) WHERE retired=1;
    DELETE FROM sync_relay_migrations WHERE migration_id='service-host-enrollments-v5';
    COMMIT;`);
}
const noteOf = (storage: SyncRelayStorage, path = binding.currentPath) =>
  storage.readServiceHostEnrollment(scope.workspaceId, path)!.note;
const move = (
  f: Fixture,
  change: LiveNoteMove,
  generation = noteOf(f.storage).generation,
  nowMs = 40,
) =>
  f.storage.moveLiveNote({
    workspaceId: scope.workspaceId,
    objectId: binding.objectId,
    generation,
    nowMs,
    ...change,
  });

it("fills the live note record from v4 enrollments, and keeps a live note live and served", async () => {
  const f = await fixture(),
    pending = await fixture(),
    live = f.enroll();
  retainServiceActivation(f.raw, key.namespace, true);
  for (const name of ["paused", "pausing", "stopped", "uncovered"]) {
    f.seed(scope.workspaceId, `${name}-object`, `docs/${name}.md`, `${name}-share`);
    f.enroll({ path: `docs/${name}.md`, shareId: `${name}-share` });
  }
  for (const path of ["docs/paused.md", "docs/pausing.md"])
    f.storage.setServiceHostEnrollmentEnabled({ ...f.input, path, enabled: false, nowMs: 20 });
  f.release("paused-object");
  f.stop({ path: "docs/stopped.md" });
  f.raw.exec("UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=20");
  expect(f.release("uncovered-object")).toMatchObject({ retired: true, ownerStop: null });
  f.raw
    .prepare(
      "UPDATE sync_relay_share_grants SET status='active',revoked_at_ms=NULL WHERE share_id=?",
    )
    .run(scope.shareId);
  pending.enroll();
  retainServiceActivation(pending.raw, key.namespace);
  downgradeToV4(f);
  downgradeToV4(pending);
  const before = Date.now(),
    reopened = withHistory(openSyncRelayStorage(f.path, f.config)),
    reopenedPending = openSyncRelayStorage(pending.path, pending.config);
  try {
    const filled = (path: string) => {
      const enrollment = reopened.readServiceHostEnrollment(scope.workspaceId, path)!;
      const { sinceMs, ...note } = enrollment.note;
      return { ...note, since: sinceMs === enrollment.updatedAtMs ? "updated" : sinceMs };
    };
    const off = (reason: string, changedBy = "person:owner-1") => ({
      generation: 1,
      state: "off",
      reason,
      cause: null,
      since: "updated",
      changedBy,
    });
    expect(
      Object.fromEntries(
        ["a", "paused", "pausing", "stopped", "uncovered"].map((name) => [
          name,
          filled(`docs/${name}.md`),
        ]),
      ),
    ).toEqual({
      a: {
        generation: 1,
        state: "live",
        reason: null,
        cause: null,
        since: "updated",
        changedBy: "server",
      },
      paused: off("paused"),
      pausing: off("paused"),
      stopped: off("stopped"),
      uncovered: off("access-ended", "server"),
    });
    expect(reopened.readServiceHostEnrollment(scope.workspaceId, "docs/pausing.md")).toMatchObject({
      enabled: true,
      ownerStop: "pause",
    });
    const starting = noteOf(reopenedPending);
    expect(starting).toMatchObject({
      generation: 1,
      state: "starting",
      reason: null,
      changedBy: "server",
    });
    expect(starting.sinceMs).toBeGreaterThanOrEqual(before);
    expect(serviceHostDocumentEnabled(reopened as StorageContext, binding)).toBe(true);
    expect(
      authorizeServiceHostReplication(reopened, {
        ...key,
        workspaceId: scope.workspaceId,
        bearer: deriveServiceHostBearer(live, key),
        method: "GET",
        pathname: `/sync/${scope.workspaceId}/hosted/log`,
      }),
    ).toBe("owner-1");
    expect(reopened.hasKeptServiceHostEnrollment(scope.workspaceId, "docs/uncovered.md")).toBe(
      false,
    );
  } finally {
    reopened.close();
    reopenedPending.close();
  }
  const again = openSyncRelayStorage(f.path, f.config);
  try {
    expect(noteOf(again)).toMatchObject({ generation: 1, state: "live" });
  } finally {
    again.close();
  }
});

it("starts a note once per start on every way in, and leaves one whose start failed off until Resume", async () => {
  const f = await fixture();
  expect(f.enroll().note).toEqual({
    generation: 1,
    state: "starting",
    reason: null,
    cause: null,
    sinceMs: 10,
    changedBy: "person:owner-1",
  });
  f.enroll({ nowMs: 15 });
  ownerOpen(f);
  f.resume({ nowMs: 30 });
  expect(noteOf(f.storage)).toMatchObject({ generation: 1, state: "starting", sinceMs: 10 });
  f.pause();
  f.enroll({ nowMs: 40 });
  expect(() => ownerOpen(f, 40)).toThrow();
  expect(noteOf(f.storage)).toMatchObject({ generation: 1, state: "off", reason: "paused" });
  f.resume({ nowMs: 50 });
  f.resume({ nowMs: 55 });
  expect(noteOf(f.storage)).toMatchObject({
    generation: 2,
    state: "starting",
    sinceMs: 50,
    changedBy: "person:owner-1",
  });
  f.stop();
  expect(noteOf(f.storage)).toMatchObject({ generation: 2, state: "off", reason: "stopped" });
  f.enroll({ nowMs: 60 });
  f.resume({ nowMs: 70 });
  f.enroll({ nowMs: 75 });
  expect(noteOf(f.storage)).toMatchObject({ generation: 3, state: "starting", sinceMs: 70 });
  for (const cause of ["failing", "refused"] as const) {
    move(f, { move: "start-failed", cause });
    expect(f.enroll({ nowMs: 80 }).note).toMatchObject({ state: "off", reason: "start-failed" });
    expect(ownerOpen(f, 85).note).toMatchObject({ state: "off", reason: "start-failed", cause });
    expect(f.storage.hasKeptServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toBe(
      true,
    );
    const generation = noteOf(f.storage).generation;
    f.resume({ nowMs: 90 });
    f.resume({ nowMs: 95 });
    expect(noteOf(f.storage)).toMatchObject({
      generation: generation + 1,
      state: "starting",
      sinceMs: 90,
    });
  }
  move(f, { move: "start-failed", cause: "no-lineage" });
  expect(f.enroll({ nowMs: 100 }).note).toMatchObject({ generation: 5, state: "off" });
  ownerOpen(f, 110);
  ownerOpen(f, 115);
  expect(noteOf(f.storage)).toMatchObject({ generation: 6, state: "starting", sinceMs: 110 });
});

// A workspace member's open. `member-1` joins the fixture's workspace at
// once, and the owner sets members to `level`.

const MEMBER = "member-1";
function setMemberLevel(f: Fixture, level: "view" | "comment" | "edit") {
  expect(
    f.storage.setWorkspaceMemberLevel({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      level,
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 6,
    }),
  ).toEqual({ ok: true });
}
function addMember(f: Fixture, level: "view" | "comment" | "edit" = "edit") {
  expect(
    f.storage.inviteWorkspaceMember({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      workspaceName: "Plans",
      email: "sam@example.test",
      recipientUserId: MEMBER,
      newMemberId: () => "member-entry",
      newGrantId: () => "member-grant",
      newShareId: () => "members-share",
      nowMs: 5,
    }),
  ).toMatchObject({ ok: true });
  setMemberLevel(f, level);
}
const memberOpen = (
  f: Fixture,
  changes: {
    userId?: string;
    path?: string;
    nowMs?: number;
    changed?(changed: boolean): void;
  } = {},
) =>
  f.storage.ensureOwnedLiveDocument({
    intent: "member-open",
    userId: MEMBER,
    workspaceId: scope.workspaceId,
    path: binding.currentPath,
    nowMs: 30,
    guard() {},
    ...changes,
  });
const enrolled = (f: Fixture, path = binding.currentPath) =>
  f.storage.readServiceHostEnrollment(scope.workspaceId, path);

// Proves: a member at Edit hosts the document they open, under the owner,
// with demand recorded as an agent's open records it.
it("hosts a document a member at Edit opens and records the open as demand", async () => {
  const f = await fixture();
  addMember(f);
  const heard: boolean[] = [];
  expect(
    memberOpen(f, {
      changed: (value) => {
        heard.push(value);
      },
    }),
  ).toMatchObject({
    objectId: binding.objectId,
    ownerUserId: "owner-1",
    shareId: "members-share",
    enabled: true,
    retired: false,
    ownerStop: null,
    ownerDemand: false,
    demandAtMs: 30,
  });
  expect(heard).toEqual([true]);
  expect(serviceHostDocumentEnabled(f.storage as StorageContext, binding, 30)).toBe(true);
  // A second open renews the demand and changes nothing else.
  expect(
    memberOpen(f, {
      nowMs: 40,
      changed: (value) => {
        heard.push(value);
      },
    }),
  ).toMatchObject({ enabled: true, demandAtMs: 40 });
  expect(heard).toEqual([true, false]);
});

// Proves: the account, its grant and its level come from storage. Comment,
// View, a path outside the workspace reach, an account outside the
// workspace, the owner and a path share's recipient all write nothing.
it.each([
  [
    "a member at Comment",
    (f: Fixture) => {
      addMember(f, "comment");
      return memberOpen(f);
    },
  ],
  [
    "a member at View",
    (f: Fixture) => {
      addMember(f, "view");
      return memberOpen(f);
    },
  ],
  [
    "a path outside the workspace reach",
    (f: Fixture) => {
      addMember(f);
      return memberOpen(f, { path: ".env/notes.md" });
    },
  ],
  [
    "an account outside the workspace",
    (f: Fixture) => {
      addMember(f);
      return memberOpen(f, { userId: "stranger" });
    },
  ],
  [
    "the owner",
    (f: Fixture) => {
      addMember(f);
      return memberOpen(f, { userId: "owner-1" });
    },
  ],
  [
    "a path share's recipient at Edit",
    (f: Fixture) => {
      addMember(f);
      return memberOpen(f, { userId: scope.userId });
    },
  ],
] as const)("refuses a member open by %s", async (_, open) => {
  const f = await fixture();
  expect(() => open(f)).toThrow("not found");
  expect(enrolled(f)).toBeNull();
  expect(f.storage.listServiceHostEnrollments()).toEqual([]);
});

// Proves: the open reads the membership again inside its transaction, so a
// removal or a level drop after the route checked the grant refuses it.
it.each(["removed", "dropped to Comment"] as const)(
  "refuses a member open when the member is %s after the route's check",
  async (change) => {
    const f = await fixture();
    addMember(f);
    const checked = f.storage.listActiveShareGrantsForRecipient("members-share", MEMBER);
    expect(checked.map((grant) => grant.grantId)).toEqual(["member-grant"]);
    if (change === "removed") {
      expect(
        f.storage.removeWorkspaceMember({
          workspaceId: scope.workspaceId,
          actorUserId: "owner-1",
          memberId: "member-entry",
          nowMs: 20,
        }),
      ).toEqual({ ok: true });
    } else setMemberLevel(f, "comment");
    expect(() => memberOpen(f)).toThrow("not found");
    expect(enrolled(f)).toBeNull();
  },
);

// Proves: ending the membership deletes its row, yet a page a member opened
// still reads as member-opened, so it stops counting at once and retires.
it("retires a member-opened page once the owner ends the membership", async () => {
  const f = await fixture();
  addMember(f);
  expect(
    f.storage.revokeShareGrant({ shareId: scope.shareId, grantId: scope.grantId, revokedAtMs: 20 })
      .ok,
  ).toBe(true);
  memberOpen(f);
  expect(
    f.storage.endWorkspaceMembership({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      nowMs: 40,
    }),
  ).toEqual({ ok: true });
  expect(f.storage.serviceHostEnrollmentCovered(enrolled(f)!, 40)).toBe(false);
  expect(serviceHostDocumentEnabled(f.storage as StorageContext, binding, 40)).toBe(false);
  expect(
    f.storage.releaseServiceHostEnrollment({
      workspaceId: scope.workspaceId,
      objectId: binding.objectId,
      nowMs: 40,
    }),
  ).toMatchObject({ enabled: false, retired: true });
});

it("rebinds a stopped, drained, moved enrollment on Resume by new or old path with exact usage accounting", async () => {
  for (const resumePath of ["docs/moved-to-a-much-longer-name.md", binding.currentPath] as const) {
    const f = await fixture();
    const targetPath = "docs/moved-to-a-much-longer-name.md";
    const first = f.enroll();
    const currentUsage = () =>
      Number(
        f.raw
          .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id=?")
          .get(scope.workspaceId)!.usage_bytes,
      );
    const moveTo = (path: string, seq = 2) => {
      f.raw
        .prepare(
          `INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
           VALUES (?,?,?,?,'main',?,?,'text',1,20)`,
        )
        .run(scope.workspaceId, first.objectId, seq, `moment-moved-${seq}`, path, "b".repeat(64));
      f.raw
        .prepare("UPDATE sync_relay_current_files SET path=? WHERE workspace_id=? AND path=?")
        .run(path, scope.workspaceId, binding.currentPath);
    };
    const ordinaryBasisCharge = (path: string) =>
      Buffer.byteLength(
        JSON.stringify([
          scope.workspaceId,
          "main",
          first.objectId,
          document.lineageClaimId,
          1,
          "origin-1",
          0,
          "epoch",
          "stream",
          path,
          "b".repeat(64),
          1,
        ]),
      );
    f.raw
      .prepare(
        `INSERT INTO sync_relay_live_document_ordinary_bases(workspace_id,main_version_id,object_id,lineage_claim_id,base_relay_seq,base_origin_id,base_origin_seq,replication_epoch,stream_identity,current_path,projected_sha256,projected_byte_length,accounted_bytes)
         VALUES (?,'main',?,?,1,'origin-1',0,'epoch','stream',?,?,1,?)`,
      )
      .run(
        scope.workspaceId,
        first.objectId,
        document.lineageClaimId,
        binding.currentPath,
        "b".repeat(64),
        ordinaryBasisCharge(binding.currentPath),
      );
    f.storage.setServiceHostEnrollmentEnabled({
      ...f.input,
      enabled: false,
      retire: true,
      nowMs: 20,
    });
    moveTo(targetPath);

    expect(
      f.storage.canResumeMovedServiceHostEnrollment(
        f.storage.readServiceHostEnrollmentByObjectId(scope.workspaceId, first.objectId)!,
        targetPath,
      ),
    ).toBe(false);
    expect(() => f.resume({ path: resumePath, nowMs: 30 })).toThrow("still finishing Stop");

    f.release();
    const drained = f.storage.readServiceHostEnrollmentByObjectId(
      scope.workspaceId,
      first.objectId,
    )!;
    expect(f.storage.canResumeMovedServiceHostEnrollment(drained, targetPath)).toBe(true);
    expect(
      refusal(() =>
        f.storage.ensureOwnedLiveDocument({
          intent: "owner-open",
          workspaceId: scope.workspaceId,
          ownerUserId: "owner-1",
          path: targetPath,
          nowMs: 30,
          guard() {},
        }),
      ),
    ).toBe("document-unavailable");
    expect(() => f.enroll({ path: targetPath, nowMs: 30 })).toThrow("moved");

    const usageBefore = currentUsage();
    const resumed = f.resume({ path: resumePath, nowMs: 30 });
    expect(resumed).toMatchObject({
      objectId: first.objectId,
      path: targetPath,
      enabled: true,
      retired: false,
      ownerStop: null,
      note: expect.objectContaining({ state: "starting" }),
    });
    expect(f.storage.readServiceHostEnrollment(scope.workspaceId, binding.currentPath)).toBeNull();
    expect(
      f.raw
        .prepare(
          "SELECT current_path FROM sync_relay_live_documents WHERE workspace_id=? AND object_id=? AND lineage_state='current'",
        )
        .get(scope.workspaceId, first.objectId),
    ).toEqual({ current_path: targetPath });
    expect(
      f.raw
        .prepare(
          "SELECT current_path,accounted_bytes FROM sync_relay_live_document_ordinary_bases WHERE workspace_id=? AND object_id=?",
        )
        .get(scope.workspaceId, first.objectId),
    ).toEqual({
      current_path: targetPath,
      accounted_bytes: ordinaryBasisCharge(targetPath),
    });
    const pathDelta =
      Buffer.byteLength(JSON.stringify(targetPath)) -
      Buffer.byteLength(JSON.stringify(binding.currentPath));
    expect(currentUsage() - usageBefore).toBe(pathDelta * 3);

    let changedOnRetry = true;
    const retried = f.storage.ensureOwnedLiveDocument({
      intent: "owner-resume",
      workspaceId: scope.workspaceId,
      ownerUserId: "owner-1",
      path: targetPath,
      nowMs: 35,
      guard() {},
      changed: (value) => {
        changedOnRetry = value;
      },
    });
    expect(changedOnRetry).toBe(false);
    expect(retried.path).toBe(targetPath);
  }
});
