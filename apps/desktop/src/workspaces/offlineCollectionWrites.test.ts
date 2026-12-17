import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_OFFLINE_WRITES_BYTES,
  MAX_OFFLINE_WRITES_PER_TABLE,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import {
  countPendingOfflineWritesInFolder,
  createOfflineCollectionWriteStore,
  createUnpersistedOfflineWritesTracker,
  pendingOfflineWriteKeysInFolder,
} from "./offlineCollectionWrites";

const field = {
  fieldId: "name",
  name: "Name",
  type: "text" as const,
  required: true,
  unique: false,
};

const write = (key: string, value: string): PersistedOfflineWrite => ({
  key,
  kind: "edit",
  record: { id: 1, key: "1" },
  name: "Alice",
  operationId: "edit",
  values: { name: { value, under: field } },
  baseVersion: 2,
  label: "Saved the edit",
  undo: false,
});

let dir = "";
const signal = new AbortController().signal;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dohc-offline-writes-"));
});

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("offlineCollectionWrites", () => {
  it("persists queued writes across restarts and removes the file when emptied or cleared", async () => {
    const first = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-a",
      authorize: () => {},
    });
    const entry = write("11111111-1111-4111-8111-111111111111", "Alicia");
    await first.save("table-1", [entry], signal);

    const reopened = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-a",
      authorize: () => {},
    });
    expect(await reopened.read("table-1", signal)).toEqual({
      writes: [entry],
      hostEpochMismatch: false,
    });

    await reopened.save("table-1", [], signal);
    expect(await reopened.read("table-1", signal)).toEqual({
      writes: [],
      hostEpochMismatch: false,
    });

    await reopened.save("table-1", [entry], signal);
    await reopened.clear();
    expect(await reopened.read("table-1", signal)).toEqual({
      writes: [],
      hostEpochMismatch: false,
    });
  });

  it("flags hostEpochMismatch when the server host epoch changed while offline", async () => {
    const storeA = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    const entry = write("22222222-2222-4222-8222-222222222222", "Alicia");
    await storeA.save("table-1", [entry], signal);

    const storeB = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-2",
      authorize: () => {},
    });
    expect(await storeB.read("table-1", signal)).toEqual({
      writes: [entry],
      hostEpochMismatch: true,
    });
  });

  it("ignores files with a different owner binding or a symlink", async () => {
    const storeA = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-A",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    await storeA.save("table-1", [write("33333333-3333-4333-8333-333333333333", "Secret")], signal);

    const storeB = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-B",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    expect(await storeB.read("table-1", signal)).toEqual({
      writes: [],
      hostEpochMismatch: false,
    });

    await storeA.clear();
    const outside = join(dir, "outside.json");
    await writeFile(outside, "{}");
    await symlink(outside, join(dir, "offline-writes.json"));
    expect(await storeA.read("table-1", signal)).toEqual({
      writes: [],
      hostEpochMismatch: false,
    });
  });

  it("rejects saves that exceed the count or byte limit with limit, unit, and actual usage", async () => {
    const store = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    const tooMany = Array.from({ length: MAX_OFFLINE_WRITES_PER_TABLE + 1 }, (_, index) =>
      write(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, "x"),
    );
    await expect(store.save("table-1", tooMany, signal)).rejects.toThrow(
      `maximum ${MAX_OFFLINE_WRITES_PER_TABLE} queued changes per table (got ${MAX_OFFLINE_WRITES_PER_TABLE + 1})`,
    );

    const huge = write(
      "44444444-4444-4444-8444-444444444444",
      "x".repeat(MAX_OFFLINE_WRITES_BYTES),
    );
    await expect(store.save("table-1", [huge], signal)).rejects.toThrow(
      `maximum ${MAX_OFFLINE_WRITES_BYTES} bytes`,
    );
  });

  it("supports signed-out subset-only discards and counts pending writes in a folder", async () => {
    const store = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    const first = write("55555555-5555-4555-8555-555555555555", "One");
    const second = write("66666666-6666-4666-8666-666666666666", "Two");
    await store.save("table-1", [first, second], signal);
    expect(await countPendingOfflineWritesInFolder(dir)).toBe(2);

    await store.save("table-1", [second], signal, { allowSubsetOnly: true });
    expect(await countPendingOfflineWritesInFolder(dir)).toBe(1);

    const extra = write("77777777-7777-4777-8777-777777777777", "Three");
    await expect(
      store.save("table-1", [second, extra], signal, { allowSubsetOnly: true }),
    ).rejects.toThrow("Sign in to your server before adding offline Collection changes.");
  });

  it("round-trips uncertain sent requests and tracks unpersisted saves for account switches", async () => {
    const store = createOfflineCollectionWriteStore({
      directory: dir,
      binding: "owner-binding-1",
      hostEpoch: () => "epoch-1",
      authorize: () => {},
    });
    const key = "88888888-8888-4888-8888-888888888888";
    const uncertainCreate: PersistedOfflineWrite = {
      key,
      kind: "create",
      record: null,
      operationId: "create",
      values: { name: { value: "Ada", under: field } },
      baseVersion: 0,
      sent: 0,
      uncertain: true,
      sentRequest: {
        workspaceId: "ws-1",
        datasetId: "ds-1",
        revision: 3,
        revisionSha256: "rev-3-sha",
        operationId: "create",
        input: { values: { name: "Ada" } },
        idempotencyKey: key,
      },
      label: "Created a record",
      undo: false,
    };
    await store.save("table-1", [uncertainCreate], signal);
    expect(await store.read("table-1", signal)).toEqual({
      writes: [uncertainCreate],
      hostEpochMismatch: false,
    });
    expect(await pendingOfflineWriteKeysInFolder(dir)).toEqual([key]);

    const tracker = createUnpersistedOfflineWritesTracker();
    const t1 = tracker.beginSave(1, "ws-1\0ds-1\0table-1", "owner-a", [
      "99999999-9999-4999-8999-999999999999",
    ]);
    // In-flight save counts for another account, not the same account.
    expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual([
      "99999999-9999-4999-8999-999999999999",
    ]);
    expect([...tracker.pendingKeysForOtherAccount("owner-a")]).toEqual([]);

    // Failed save stays tracked for account-switch warning until succeeded, cleared, or sender closes.
    tracker.saveFailed(1, "ws-1\0ds-1\0table-1", t1);
    expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual([
      "99999999-9999-4999-8999-999999999999",
    ]);

    // Stale success from an older token cannot clear a newer failed save.
    const t2 = tracker.beginSave(1, "ws-1\0ds-1\0table-1", "owner-a", [
      "99999999-9999-4999-8999-999999999999",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
    tracker.saveSucceeded(1, "ws-1\0ds-1\0table-1", t1);
    tracker.saveFailed(1, "ws-1\0ds-1\0table-1", t2);
    expect([...tracker.pendingKeysForOtherAccount("owner-b")].sort()).toEqual([
      "99999999-9999-4999-8999-999999999999",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);

    // Clearing other owners on adopting account B clears account A's entries.
    tracker.clearOtherOwners("owner-b");
    expect([...tracker.pendingKeysForOtherAccount("owner-b")]).toEqual([]);

    // Closing the sender clears its unpersisted entries.
    const t3 = tracker.beginSave(2, "ws-1\0ds-1\0table-1", "owner-b", [key]);
    tracker.saveFailed(2, "ws-1\0ds-1\0table-1", t3);
    expect([...tracker.pendingKeysForOtherAccount("owner-a")]).toEqual([key]);
    tracker.clearSender(2);
    expect([...tracker.pendingKeysForOtherAccount("owner-a")]).toEqual([]);
  });
});
