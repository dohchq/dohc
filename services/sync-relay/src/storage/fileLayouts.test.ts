import { sha256Hex } from "@dohc/workspace-core/hash";
import { afterEach, expect, it, vi } from "vitest";
import { openSyncRelayStorage } from "../storage";
import { closeTestStorage, closeTestStorages, storagePath, testStorage } from "../testing";
import { initializeAccountDeletion, purgeAccountRows } from "./accountDeletion";
import { readAccountUsage } from "./accountPlans";
import { collectWithFileLayouts } from "./blobs";
import type { StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";
import { completeFileLayout, createFileLayoutTables, readFileLayout } from "./fileLayouts";
import { type FileParts, verifyFilePartsInTransaction } from "./fileParts";
import { REFUSED_OP_KIND } from "./relayAdmission";
import { workspaceUsageBytes } from "./workspaces";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

const workspace = "árbol";
const block = Buffer.alloc(1024 * 1024, 7);
const tail = Buffer.from("first");
const changed = Buffer.from("other");
function layout(...parts: Buffer[]): FileParts {
  const bytes = Buffer.concat(parts);
  return { byteLength: bytes.length, sha256: sha256Hex(bytes), partSha256s: parts.map(sha256Hex) };
}
const first = layout(block, tail);
const second = layout(block, changed);

async function fixture(workspaceQuotaBytes?: number, accountQuotaBytes: number | null = null) {
  const storage = (await testStorage({
    blobGraceMs: 100,
    workspaceQuotaBytes,
    accountLimits: {
      storageQuotaBytes: accountQuotaBytes,
      maxWorkspaces: null,
      maxPublications: null,
    },
  })) as StorageContext;
  const { db } = storage;
  for (const workspaceId of [workspace, "other"])
    storage.workspaces.claim({ workspaceId, ownerUserId: workspaceId, createdAtMs: 0 });
  storage.tx(() => createFileLayoutTables(db));
  const put = (content: Buffer, workspaceId = workspace) =>
    storage.putBlob({ workspaceId, content, sha256: sha256Hex(content), createdAtMs: 1 });
  const complete = (file = first, now = 2) => completeFileLayout(storage, workspace, file, now);
  const read = (file = first) => storage.readTx(() => readFileLayout(db, workspace, file.sha256));
  const collect = (now = 102) => collectWithFileLayouts(storage, workspace, { nowMs: now });
  const usage = () => workspaceUsageBytes(storage, workspace);
  const record = (file: FileParts, seq: number, kind = "moment.append") =>
    storage.tx(() =>
      db
        .prepare(`INSERT INTO sync_relay_log
      (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms)
      VALUES (?, 'origin', ?, ?, ?, 1)`)
        .run(workspace, seq, kind, JSON.stringify({ payloadAfterBlobSha256: file.sha256 })),
    );
  return { storage, db, put, complete, read, collect, usage, record };
}

it("publishes only verified ordered bytes and rolls back a failure midway through pinning", async () => {
  const { storage, db, put, complete, read, usage } = await fixture();
  put(block);
  put(tail, "other");
  expect(() => complete()).toThrow(expect.objectContaining({ reason: "missing" }));
  expect(read()).toBeNull();
  put(tail);
  expect(() => complete({ ...first, sha256: second.sha256 })).toThrow(/digest/);
  expect(() => completeFileLayout(storage, "unknown", first, 1)).toThrow(/workspace/);
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON sync_relay_file_layout_parts
    WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  expect(() => complete()).toThrow("interrupted");
  expect(read()).toBeNull();
  expect(usage()).toBe(first.byteLength);
  expect(db.prepare("SELECT * FROM sync_relay_file_layout_parts").all()).toEqual([]);
  db.exec("DROP TRIGGER interrupt");
  let reads = 0;
  complete({
    ...first,
    get partSha256s() {
      return ++reads === 1 ? first.partSha256s : second.partSha256s;
    },
  });
  expect(read()).toEqual(first);
  expect(storage.missingBlobs(workspace, [first.sha256])).toEqual([first.sha256]);
  expect(storage.getBlob(workspace, first.sha256)).toBeNull();
  expect(storage.readTx(() => readFileLayout(db, "other", first.sha256))).toBeNull();
});

it("charges metadata once even for repeated positions, renews only layout grace and releases it exactly", async () => {
  const repeated = layout(block, block);
  const probe = await fixture();
  probe.put(block);
  probe.complete(repeated);
  const total = probe.usage();
  expect(total).toBeGreaterThan(block.length);
  expect(total).toBeLessThan(block.length + 1024);
  for (const [workspaceLimit, accountLimit] of [
    [total - 1, total],
    [total, total - 1],
  ]) {
    const f = await fixture(workspaceLimit, accountLimit);
    f.put(block);
    expect(() => f.complete(repeated)).toThrow(SyncRelayQuotaExceededError);
    expect(f.read(repeated)).toBeNull();
    expect(f.usage()).toBe(block.length);
  }
  const f = await fixture(total, total);
  f.put(block);
  f.complete(repeated);
  f.complete(repeated, 50);
  const changes = () => f.db.prepare("SELECT total_changes() AS n").get()?.n;
  const before = changes();
  f.complete(repeated, 50);
  f.complete(repeated, 1);
  expect(changes()).toBe(before);
  expect(readAccountUsage(f.storage, workspace).storageBytes).toBe(total);
  expect((await f.collect(149)).removed).toBe(0);
  expect(f.read(repeated)).toEqual(repeated);
  expect((await f.collect(150)).removed).toBe(1);
  expect(f.read(repeated)).toBeNull();
  expect(f.usage()).toBe(0);
});

it("preserves prior and current file bytes across reopen, independently of a raw body", async () => {
  const { storage, put, complete, record } = await fixture();
  put(block);
  put(tail);
  put(changed);
  put(Buffer.concat([block, tail]));
  complete();
  complete(second);
  record(first, 1);
  record(second, 2);
  const path = storagePath(storage);
  closeTestStorage(storage);
  const reopened = openSyncRelayStorage(path, { blobGraceMs: 0 }) as StorageContext;
  try {
    expect((await collectWithFileLayouts(reopened, workspace, { nowMs: 1000 })).removed).toBe(0);
    for (const file of [first, second])
      reopened.tx(() => {
        const stored = readFileLayout(reopened.db, workspace, file.sha256);
        expect(stored).toEqual(file);
        verifyFilePartsInTransaction(reopened.db, workspace, stored!);
      });
    expect(sha256Hex(reopened.getBlob(workspace, first.sha256)!)).toBe(first.sha256);
    expect(reopened.getBlob(workspace, second.sha256)).toBeNull();
  } finally {
    reopened.close();
  }
});

it("collects refused layouts and releases only parts the remaining version no longer uses", async () => {
  const { put, complete, read, record, collect } = await fixture();
  put(block);
  put(tail);
  put(changed);
  complete();
  complete(second);
  record(first, 1);
  record(second, 2, REFUSED_OP_KIND);
  expect((await collect()).removedSha256s).toEqual([sha256Hex(changed)]);
  expect(read()).toEqual(first);
  expect(read(second)).toBeNull();
});

it("keeps an open proposal and its Undo window through the deadline", async () => {
  const { storage, db, put, complete, collect, read } = await fixture();
  put(block);
  put(tail);
  put(Buffer.concat([block, tail]));
  complete();
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: workspace,
      granterUserId: workspace,
      selectorJson: "{}",
      createdAtMs: 1,
    },
    grant: {
      grantId: "g",
      shareId: "s",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  storage.tx(() => {
    db.prepare(`INSERT INTO sync_relay_share_proposals
      (proposal_id,share_id,workspace_id,proposed_by_user_id,version_id,submit_id,state,created_at_ms)
      VALUES ('p','s',?,'reader','main','submit','open',1)`).run(workspace);
    db.prepare(`INSERT INTO sync_relay_share_proposal_ops
      (proposal_id,op_index,operation,after_blob_sha256,recorded_at_ms)
      VALUES ('p',0,'write',?,1)`).run(first.sha256);
  });
  expect((await collect()).removed).toBe(0);
  storage.tx(() => {
    db.exec("UPDATE sync_relay_share_proposals SET state='declined' WHERE proposal_id='p'");
    db.prepare(`INSERT INTO sync_relay_share_removals
      (undo_id,share_id,owner_user_id,expires_at_ms,grants_json,credentials_json,proposals_json)
      VALUES ('undo','s',?,200,'[]','[]','["p"]')`).run(workspace);
  });
  expect((await collect(199)).removed).toBe(0);
  expect(read()).toEqual(first);
  expect((await collect(200)).removed).toBe(3);
  expect(read()).toBeNull();
});

it("refuses conflicting retries, damaged bytes and broken ordinals without repairing the layout", async () => {
  const { db, put, complete, read } = await fixture();
  put(block);
  put(tail);
  put(changed);
  complete();
  expect(() => complete({ ...second, sha256: first.sha256 })).toThrow(/match/);
  db.prepare("UPDATE sync_relay_blobs SET content=? WHERE sha256=?").run(changed, sha256Hex(tail));
  expect(() => complete()).toThrow(expect.objectContaining({ reason: "corrupt" }));
  db.exec("DELETE FROM sync_relay_file_layout_parts WHERE ordinal=0");
  expect(read).toThrow(expect.objectContaining({ reason: "corrupt" }));
  expect(() => complete()).toThrow(expect.objectContaining({ reason: "corrupt" }));
});

it.each([0, 18])("rechecks new pins after discovery with %i extra candidates", async (extras) => {
  const { storage, put, complete, read, collect } = await fixture();
  put(block);
  put(tail);
  for (let i = 0; i < extras; i++) put(Buffer.from([i]));
  const tx = storage.tx.bind(storage);
  vi.spyOn(storage, "tx").mockImplementationOnce((run) => {
    complete(first, 102);
    return tx(run);
  });
  expect((await collect()).removed).toBe(extras);
  expect(read()).toEqual(first);
});

it("rechecks layout age after discovery", async () => {
  const { storage, put, complete, read, collect } = await fixture();
  put(block);
  put(tail);
  complete();
  const tx = storage.tx.bind(storage);
  vi.spyOn(storage, "tx").mockImplementationOnce((run) => {
    complete(first, 102);
    return tx(run);
  });
  expect((await collect()).removed).toBe(0);
  expect(read()).toEqual(first);
});

it.each(["workspace", "account"])("allows %s deletion without dangling pins", async (scope) => {
  const { storage, db, put, complete, read } = await fixture();
  put(block);
  put(tail);
  complete();
  if (scope === "workspace")
    storage.tx(() =>
      db.prepare("DELETE FROM sync_relay_workspaces WHERE workspace_id=?").run(workspace),
    );
  else {
    initializeAccountDeletion(storage, "account-deletion-test-key");
    purgeAccountRows(storage, workspace, "owner@dohc.test", {
      workspaces: [{ workspaceId: workspace, replicationEpoch: null, streamIdentity: null }],
      shareIds: [],
      datasets: [],
      grantIds: [],
      publicationIds: [],
    });
  }
  expect(read()).toBeNull();
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM sync_relay_file_layout_parts").all()).toEqual([]);
});
