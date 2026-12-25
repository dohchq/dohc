import { seedCurrentFiles } from "./testing/seedCurrentFiles";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { openSyncRelayStorage, type SyncRelayStorage } from "./storage.js";
import type { StorageContext } from "./storage/context.js";
import {
  prepareLiveDeliveryWorkspace,
  registerLiveDeliveryBaseline,
} from "./storage/liveDeliveryReservations.js";

interface RawDatabase {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): unknown;
  };
}
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => RawDatabase;
};
const roots: string[] = [];
const documents = "sync_relay_live_documents";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function raw<T>(path: string, inspect: (db: RawDatabase) => T): T {
  const db = new DatabaseSync(path);
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}
function reopen(path: string): void {
  openSyncRelayStorage(path).close();
}
async function database(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-live-authority-schema-"));
  roots.push(root);
  const path = join(root, "relay.sqlite");
  reopen(path);
  return path;
}
// These rows exercise SQLite representability, not validated Yjs admission.
function baseline(db: Pick<RawDatabase, "prepare">, changed: Record<string, unknown> = {}): void {
  const row = {
    workspace_id: "workspace-1",
    main_version_id: "main",
    object_id: "object-1",
    lineage_claim_id: "a".repeat(64),
    replaces_lineage_claim_id: null,
    current_path: "docs/a.md",
    baseline_moment_relay_seq: 1,
    baseline_projected_sha256: "b".repeat(64),
    baseline_projected_byte_length: 0,
    baseline_digest: "a".repeat(64),
    baseline_bytes: new Uint8Array([0]),
    lineage_state: "current",
    admission_state: "open",
    restore_fence_generation: 0,
    registered_at_ms: 0,
    retired_at_ms: null,
    ...changed,
  };
  db.prepare(
    `INSERT INTO ${documents} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(row));
}
function workspace(db: RawDatabase): void {
  db.exec("PRAGMA foreign_keys = ON");
  db.prepare(
    "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES (?, ?, ?)",
  ).run("workspace-1", "owner-1", 0);
}

// These synthetic bytes and moments prove authority reads, not validated registration.
const readBaseline = new Uint8Array([0, 0]);
const readLineage = createHash("sha256").update(readBaseline).digest("hex");
const readDocument = {
  workspaceId: "workspace-1",
  mainVersionId: "main",
  objectId: "object-1",
  lineageClaimId: readLineage,
};
const ownerActor = { kind: "owner", userId: "owner-1" } as const;
const namedActor = { kind: "named", userId: "reader-1", grantId: "edit-1" } as const;
const readHost = {
  mode: "device",
  hostId: "host-1",
  hostEpoch: parseHostEpoch(1),
  instanceId: "instance-1",
  connectionId: "connection-1",
} as const;

function seedReadMoment(db: RawDatabase, changed: Record<string, unknown> = {}): void {
  const row = {
    workspace_id: "workspace-1",
    object_id: "object-1",
    relay_seq: 1,
    moment_id: "moment-1",
    version_id: "main",
    path: "docs/a.md",
    blob_sha256: "b".repeat(64),
    content_kind: "text",
    byte_length: 1,
    recorded_at_ms: 1,
    ...changed,
  };
  db.prepare(
    `INSERT INTO sync_relay_object_moments (${Object.keys(row).join(",")}) VALUES (${Object.keys(
      row,
    )
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(row));
}

function seedReadGrant(db: RawDatabase, changed: Record<string, unknown> = {}): void {
  const row = {
    grant_id: "edit-1",
    share_id: "share-1",
    principal_kind: "user",
    principal_user_id: "reader-1",
    principal_email: null,
    access: "edit",
    generation: 4,
    status: "active",
    created_at_ms: 0,
    revoked_at_ms: null,
    parent_grant_id: null,
    ...changed,
  };
  db.prepare(
    `INSERT INTO sync_relay_share_grants (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(row));
}

async function withBindingFixture(
  run: (storage: SyncRelayStorage, path: string) => void,
): Promise<void> {
  const path = await database();
  raw(path, (db) => {
    workspace(db);
    seedReadMoment(db);
    db.prepare(
      "INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "share-1",
      "workspace-1",
      "owner-1",
      JSON.stringify({ paths: ["docs"], versionId: null }),
      0,
    );
    seedReadGrant(db);
    seedReadGrant(db, { grant_id: "view-1", access: "view" });
  });
  const storage = openSyncRelayStorage(path);
  try {
    const context = storage as StorageContext;
    context.tx(() => {
      prepareLiveDeliveryWorkspace(context, readDocument.workspaceId, readHost.hostId);
      baseline(context.db, {
        lineage_claim_id: readLineage,
        baseline_digest: readLineage,
        baseline_bytes: readBaseline,
        baseline_projected_byte_length: 1,
        restore_fence_generation: 7,
      });
      registerLiveDeliveryBaseline(context, readDocument, readHost.hostId);
    });
    expect(
      storage.provisionLiveHostControl({
        mode: readHost.mode,
        hostId: readHost.hostId,
        updatedAtMs: 1,
        guard: () => undefined,
      }).ok,
    ).toBe(true);
    expect(
      storage.registerLiveHost({ ...readHost, updatedAtMs: 2, guard: () => undefined }).ok,
    ).toBe(true);
    seedCurrentFiles(path);
    run(storage, path);
  } finally {
    storage.close();
  }
}

it("reads the baseline binding for owner and named alike, with exact named authority, preserving the stored fence across reopen", async () => {
  await withBindingFixture((storage, path) => {
    const before = raw(path, (db) => db.prepare(`SELECT * FROM ${documents}`).all());
    for (const actor of [ownerActor, namedActor]) {
      // Nothing is recorded, so every editor gets the baseline's own path. The named share decides only admission.
      const selectorPaths = ["docs/a.md"];
      const request = { document: { ...readDocument }, actor: { ...actor } };
      const result = storage.resolveCurrentLiveDocumentBinding(request);
      const binding = {
        ...readDocument,
        currentPath: "docs/a.md",
        selectorPaths,
        restoreFenceGeneration: 7,
      };
      expect(result).toEqual({
        kind: "current",
        host: readHost,
        binding,
        view:
          actor.kind === "owner"
            ? binding
            : { ...binding, workspaceId: "named:edit-1", selectorPaths: ["docs"] },
        authority:
          actor.kind === "owner"
            ? {
                principalKind: "owner",
                principalId: "owner-1",
                grantId: null,
                grantGeneration: null,
              }
            : {
                principalKind: "named",
                principalId: "reader-1",
                grantId: "edit-1",
                grantGeneration: 4,
              },
      });
      if (result.kind !== "current") throw new Error("expected current authority");
      (result.binding.selectorPaths as string[]).push("outside");
      (result.host as { hostId: string }).hostId = "poison";
      (result.authority as { principalId: string }).principalId = "poison";
      expect(request).toEqual({ document: readDocument, actor });
      const reopened = openSyncRelayStorage(path);
      try {
        const fresh = reopened.resolveCurrentLiveDocumentBinding({ document: readDocument, actor });
        expect(fresh.kind).toBe("current");
        if (fresh.kind === "current") {
          expect(fresh.binding.selectorPaths).toEqual(selectorPaths);
          expect(fresh.binding.restoreFenceGeneration).toBe(7);
          expect(fresh.host).toEqual(readHost);
          expect(fresh.authority.principalId).toBe(actor.userId);
        }
      } finally {
        reopened.close();
      }
    }
    expect(raw(path, (db) => db.prepare(`SELECT * FROM ${documents}`).all())).toEqual(before);
  });
});

it.each([
  [
    "revoked grant",
    "UPDATE sync_relay_share_grants SET status = 'revoked', revoked_at_ms = 3 WHERE grant_id = 'edit-1'",
    "not-authorized",
  ],
] as const)("current named authority refuses %s", async (_label, sql, reason) => {
  await withBindingFixture((storage, path) => {
    raw(path, (db) => db.exec(sql));
    expect(
      storage.resolveCurrentLiveDocumentBinding({ document: readDocument, actor: namedActor }),
    ).toEqual({ kind: "refused", reason });
  });
});

it.each([JSON.stringify({ paths: ["outside"], versionId: null })])(
  "refuses a named actor on selector damage or drift, which the owner never reads: %s",
  async (selector) => {
    await withBindingFixture((storage, path) => {
      raw(path, (db) => db.prepare("UPDATE sync_relay_shares SET selector_json = ?").run(selector));
      expect(
        storage.resolveCurrentLiveDocumentBinding({ document: readDocument, actor: namedActor }),
      ).toEqual({ kind: "refused", reason: "stale-selector" });
      expect(
        storage.resolveCurrentLiveDocumentBinding({ document: readDocument, actor: ownerActor }),
      ).toMatchObject({ kind: "current", binding: { selectorPaths: ["docs/a.md"] } });
    });
  },
);

it("checks owner and workspace standing before constructing either authority envelope", async () => {
  await withBindingFixture((storage, path) => {
    expect(
      storage.resolveCurrentLiveDocumentBinding({
        document: readDocument,
        actor: { ...ownerActor, userId: "reader-1" },
      }),
    ).toEqual({ kind: "refused", reason: "not-authorized" });
    raw(path, (db) => {
      db.exec(
        "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('other-workspace', 'owner-1', 0)",
      );
      db.exec("UPDATE sync_relay_shares SET workspace_id = 'other-workspace'");
    });
    expect(
      storage.resolveCurrentLiveDocumentBinding({ document: readDocument, actor: namedActor }),
    ).toEqual({ kind: "refused", reason: "not-authorized" });
    expect(
      storage.resolveCurrentLiveDocumentBinding({ document: readDocument, actor: ownerActor }).kind,
    ).toBe("current");
  });
});
