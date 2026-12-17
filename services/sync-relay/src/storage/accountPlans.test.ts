import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openSyncRelayStorage } from "../storage";
import { parseAuthenticatedLogOps } from "../relayLogInputs";
import { closeTestStorage, closeTestStorages, storagePath, testStorage } from "../testing";
import { fenceAccount, initializeAccountDeletion } from "./accountDeletion";
import {
  ACCOUNT_LIMIT_MESSAGE,
  readAccountUsage,
  writeAccountPlan,
  type AccountLimits,
} from "./accountPlans";
import type { StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";

afterEach(closeTestStorages);

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytes = (fill: string, length: number) => Buffer.alloc(length, fill);

async function account(accountLimits: Partial<AccountLimits> = {}) {
  const storage = (await testStorage({
    accountLimits: {
      storageQuotaBytes: null,
      maxWorkspaces: null,
      maxPublications: null,
      ...accountLimits,
    },
  })) as StorageContext;
  initializeAccountDeletion(storage, "plans-key");
  for (const workspaceId of ["home", "work"])
    storage.workspaces.claim({ workspaceId, ownerUserId: "ana", createdAtMs: 1 });
  storage.workspaces.claim({ workspaceId: "ben-home", ownerUserId: "ben", createdAtMs: 1 });
  const put = (workspaceId: string, content: Buffer) =>
    storage.putBlob({ workspaceId, sha256: sha(content), content, createdAtMs: 1 });
  const plan = (
    planName: string | null,
    limits: Partial<AccountLimits>,
    updatedAtMs: number,
    userId = "ana",
  ) =>
    storage.tx(() =>
      writeAccountPlan(storage, userId, {
        planName,
        storageQuotaBytes: null,
        maxWorkspaces: null,
        maxPublications: null,
        ...limits,
        updatedAtMs,
      }),
    );
  return { storage, put, plan };
}

function refusal(run: () => unknown): SyncRelayQuotaExceededError {
  try {
    run();
  } catch (error) {
    if (error instanceof SyncRelayQuotaExceededError) return error;
    throw error;
  }
  throw new Error("expected a quota refusal");
}

describe("account plans", () => {
  it("marks its migration, indexes workspace owners, and reopens", async () => {
    const storage = await testStorage();
    const db = (storage as StorageContext).db;
    expect(
      db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id='account-plans-v1'").get(),
    ).toBeDefined();
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_sync_relay_workspaces_owner'").get(),
    ).toBeDefined();
    const path = storagePath(storage);
    closeTestStorage(storage);
    openSyncRelayStorage(path).close();
  });

  it("counts every workspace an account owns toward its storage limit", async () => {
    const { storage, put } = await account({ storageQuotaBytes: 100 });
    put("home", bytes("a", 60));
    put("ben-home", bytes("b", 90));
    const error = refusal(() => put("work", bytes("c", 60)));
    expect(error.message).toBe(ACCOUNT_LIMIT_MESSAGE);
    expect(error.limit).toEqual({ scope: "account", unit: "bytes", limit: 100, actual: 60 });
    expect(storage.getBlob("work", sha(bytes("c", 60)))).toBeNull();
    put("work", bytes("d", 40));
    // The same bytes again add nothing.
    put("home", bytes("a", 60));
  });

  it("checks the limit inside the write transaction, so a second connection can't overshoot", async () => {
    const { storage, put } = await account({ storageQuotaBytes: 100 });
    const second = openSyncRelayStorage(storagePath(storage), {
      accountLimits: { storageQuotaBytes: 100, maxWorkspaces: null, maxPublications: null },
    });
    try {
      // Each connection reads usage under its own BEGIN IMMEDIATE, after the other's commit.
      put("home", bytes("a", 60));
      const content = bytes("b", 60);
      expect(() =>
        second.putBlob({ workspaceId: "work", sha256: sha(content), content, createdAtMs: 1 }),
      ).toThrow(SyncRelayQuotaExceededError);
    } finally {
      second.close();
    }
  });

  it("lets a downgraded account read, delete, settle, and collect garbage, and pauses new uploads and chat", async () => {
    const { storage, put, plan } = await account();
    plan("Plus", { storageQuotaBytes: 1000 }, 1);
    put("home", bytes("a", 400));
    put("work", bytes("b", 400));
    plan("Free", { storageQuotaBytes: 100 }, 2);
    expect(storage.getBlob("home", sha(bytes("a", 400)))).not.toBeNull();
    // Exempt maintenance ops (file delete, settlement audit) still succeed when over storage quota.
    const deleteOps = await parseAuthenticatedLogOps(
      [
        {
          originSeq: 0,
          opKind: "moment.append",
          payload: {
            objectId: "obj-1",
            momentId: "mom-del-1",
            versionId: "main",
            operation: "delete",
            recordedAtMs: 1,
          },
          recordedAtMs: 1,
        },
      ],
      "ana",
      () => "ana@dohc.test",
    );
    storage.appendLogBatch({ workspaceId: "home", originId: "laptop", ops: deleteOps });
    expect(
      storage.fetchLogPage({ workspaceId: "home", sinceRelaySeq: 0, limit: 10 }).rows,
    ).toHaveLength(1);
    // New content-bearing chat ops are refused once the account is over its storage quota.
    const chatOps = await parseAuthenticatedLogOps(
      [
        {
          originSeq: 1,
          opKind: "chat.message.append",
          payload: {
            threadId: "t1",
            messageId: "m1",
            body: "x".repeat(200),
            authorContext: { kind: "account", accountId: "ana" },
          },
          recordedAtMs: 2,
        },
      ],
      "ana",
      () => "ana@dohc.test",
    );
    expect(() =>
      storage.appendLogBatch({ workspaceId: "home", originId: "laptop", ops: chatOps }),
    ).toThrow(SyncRelayQuotaExceededError);
    expect(() => put("home", bytes("c", 10))).toThrow(SyncRelayQuotaExceededError);
    await storage.collectUnreferencedBlobs("work", { nowMs: Number.MAX_SAFE_INTEGER });
    expect(storage.getBlob("work", sha(bytes("b", 400)))).toBeNull();
  });

  it("refuses a workspace past the limit but lets a claim retry and intake workspaces through", async () => {
    const { storage, plan } = await account({ maxWorkspaces: 2 });
    const claim = (workspaceId: string, intake?: { datasetId: string; revisionSha256: string }) =>
      storage.workspaces.claim({ workspaceId, ownerUserId: "ana", createdAtMs: 2, intake });
    const error = refusal(() => claim("third"));
    expect(error.limit).toEqual({ scope: "account", unit: "workspaces", limit: 2, actual: 2 });
    expect(claim("home")).toBe("owned");
    expect(claim("intake", { datasetId: "d", revisionSha256: "0".repeat(64) })).toBe("created");
    plan("Team", { maxWorkspaces: 5 }, 1);
    expect(claim("third")).toBe("created");
    expect(readAccountUsage(storage, "ana")).toMatchObject({
      planName: "Team",
      workspaces: 3,
      workspaceLimit: 5,
    });
  });

  it("keeps ordering across cancellation, so a late plan change can't bring a plan back", async () => {
    const { storage, plan } = await account({ storageQuotaBytes: 50 });
    expect(plan("Plus", { storageQuotaBytes: 500 }, 10)).toMatchObject({ ok: true });
    expect(plan("Plus", { storageQuotaBytes: 500 }, 10)).toMatchObject({ ok: true });
    expect(plan("Pro", { storageQuotaBytes: 900 }, 10)).toEqual({
      ok: false,
      storedUpdatedAtMs: 10,
    });
    // Equal-revision cancellation cannot overwrite a live plan at the same timestamp.
    expect(plan(null, {}, 10)).toEqual({ ok: false, storedUpdatedAtMs: 10 });
    expect(plan(null, {}, 20)).toMatchObject({ ok: true });
    // Repeating the identical tombstone at the same timestamp is idempotent.
    expect(plan(null, {}, 20)).toMatchObject({ ok: true });
    expect(readAccountUsage(storage, "ana")).toMatchObject({
      planName: null,
      storageLimitBytes: 50,
    });
    expect(plan("Plus", { storageQuotaBytes: 500 }, 15)).toEqual({
      ok: false,
      storedUpdatedAtMs: 20,
    });
    expect(plan(null, {}, 19)).toEqual({ ok: false, storedUpdatedAtMs: 20 });
    expect(plan("Plus", { storageQuotaBytes: null }, 30)).toMatchObject({ ok: true });
    expect(readAccountUsage(storage, "ana").storageLimitBytes).toBeNull();
  });

  it("forgets a deleted account's plan", async () => {
    const { storage, plan } = await account();
    plan("Plus", { storageQuotaBytes: 500 }, 10);
    fenceAccount(storage, "plans-key", "ana", "ana@dohc.test");
    expect(
      storage.db.prepare("SELECT 1 FROM sync_relay_account_plans WHERE user_id='ana'").get(),
    ).toBeUndefined();
  });
});
