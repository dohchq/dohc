import { afterEach, expect, it, vi } from "vitest";
import {
  closeTestStorages,
  inspectDatabase,
  seedNamedShare,
  storagePath,
  testStorage,
  type InspectionDatabase,
} from "../testing";
import type { StorageContext } from "./context";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

const hash = "0123456789abcdef".repeat(4);
const orphan = "f".repeat(64);

async function fixture() {
  const storage = await testStorage({ blobGraceMs: 100 });
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  const db = (storage as StorageContext).db;
  const put = (sha256: string, createdAtMs = 1) =>
    storage.putBlob({ workspaceId: "w", sha256, content: Buffer.from("bytes"), createdAtMs });
  return { storage, db, put };
}

function logInsert(db: Pick<InspectionDatabase, "prepare">) {
  return db.prepare(`INSERT INTO sync_relay_log
    (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms)
    VALUES ('w', 'origin', ?, 'opaque.future.kind', ?, 1)`);
}

function addRetainedInventory(f: Awaited<ReturnType<typeof fixture>>) {
  const roots = Array.from(
    { length: 17 },
    (_, index) => `9${index.toString(16).padStart(63, "0")}`,
  );
  for (const sha of roots) f.put(sha);
  logInsert(f.db).run(100_000, JSON.stringify(roots));
}

it("preserves the grace boundary and returns sorted actual deletions across chunks", async () => {
  const f = await fixture();
  const hashes = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(64, "0"));
  for (const sha of [...hashes].reverse()) f.put(sha, 900);
  f.put(hash, 901);
  const [first, second] = await Promise.all([
    f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 }),
    f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 }),
  ]);
  expect([...first.removedSha256s, ...second.removedSha256s].sort()).toEqual(hashes);
  expect(first.removedSha256s).toEqual([...first.removedSha256s].sort());
  expect(second.removedSha256s).toEqual([...second.removedSha256s].sort());
  expect(f.storage.getBlob("w", hash)).not.toBeNull();
  expect(await f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 })).toEqual({
    removed: 0,
    removedSha256s: [],
  });
});

it("ignores null proposal hashes and pins from other workspaces during discovery", async () => {
  const f = await fixture();
  f.put(hash);
  f.put(orphan);
  f.storage.workspaces.claim({ workspaceId: "other", ownerUserId: "owner", createdAtMs: 1 });
  f.db.exec(`INSERT INTO sync_relay_shares
    (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
    VALUES ('s', 'w', 'owner', '{}', 1), ('other', 'other', 'owner', '{}', 1);
    INSERT INTO sync_relay_share_proposals
    (proposal_id, share_id, workspace_id, proposed_by_user_id, version_id, submit_id, state, created_at_ms)
    VALUES ('p', 's', 'w', 'reader', 'main', 'submit', 'open', 1),
           ('q', 'other', 'other', 'reader', 'main', 'submit', 'open', 1)`);
  f.db
    .prepare(`INSERT INTO sync_relay_share_proposal_ops
    (proposal_id, op_index, operation, after_blob_sha256, recorded_at_ms)
    VALUES ('p', 0, 'delete', NULL, 1), ('p', 1, 'write', ?, 1),
           ('p', 2, 'write', ?, 1), ('q', 0, 'write', ?, 1)`)
    .run(hash, hash, orphan);

  const collect = () => f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 });
  expect((await collect()).removedSha256s).toEqual([orphan]);
  // With only the pinned blob left, discovery should skip the write transaction.
  const tx = vi.spyOn(f.storage as StorageContext, "tx");
  expect((await collect()).removedSha256s).toEqual([]);
  expect(tx).not.toHaveBeenCalled();
});

it.each(["direct", "bulk"])("rechecks late references on %s deletion", async (mode) => {
  const f = await fixture();
  if (mode === "bulk") addRetainedInventory(f);
  const proposalHash = "a".repeat(64);
  const publicationHash = "b".repeat(64);
  const noncanonical = "opaque-blob-id";
  const retained = [hash, noncanonical, proposalHash, publicationHash];
  for (const sha of [...retained, orphan]) f.put(sha);
  seedNamedShare(f.storage, {
    shareId: "s",
    workspaceId: "w",
    granterUserId: "owner",
    selectorJson: "{}",
    createdAtMs: 1,
    grantId: "g",
    principalUserId: "reader",
    access: "view",
  });
  const external = inspectDatabase(storagePath(f.storage), { foreignKeys: true });
  const context = f.storage as StorageContext;
  const originalTx = context.tx.bind(context);
  vi.spyOn(context, "tx").mockImplementationOnce((run) => {
    external.exec("BEGIN IMMEDIATE");
    logInsert(external).run(0, JSON.stringify({ opaque: hash, noncanonical }));
    external.exec(`INSERT INTO sync_relay_share_proposals
      (proposal_id, share_id, workspace_id, proposed_by_user_id, version_id, submit_id, state, created_at_ms)
      VALUES ('p', 's', 'w', 'reader', 'main', 'submit', 'open', 1)`);
    external
      .prepare(`INSERT INTO sync_relay_share_proposal_ops
      (proposal_id, op_index, operation, after_blob_sha256, recorded_at_ms) VALUES ('p', 0, 'write', ?, 1)`)
      .run(proposalHash);
    external
      .prepare(`INSERT INTO sync_relay_app_publications
      (publication_id, workspace_id, share_id, grant_id, grant_generation, owner_user_id,
        manifest_sha256, created_at_ms, active, authority_revision)
      VALUES ('pub', 'w', 's', 'g', 1, 'owner', ?, 1, 0, 1)`)
      .run(publicationHash);
    external
      .prepare(`INSERT INTO sync_relay_app_publication_blobs VALUES ('pub', 'w', ?)`)
      .run(publicationHash);
    external.exec("COMMIT");
    return originalTx(run);
  });
  expect(await f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 })).toEqual({
    removed: 1,
    removedSha256s: [orphan],
  });
  for (const sha of retained) expect(f.storage.getBlob("w", sha)).not.toBeNull();
});

it("does not delete after a partial locked log scan fails", async () => {
  const f = await fixture();
  addRetainedInventory(f);
  const hashes = [hash, orphan, "a".repeat(64), "b".repeat(64)];
  for (const sha of hashes) f.put(sha);
  const context = f.storage as StorageContext;
  context.tx(() => {
    const insert = logInsert(f.db);
    for (let index = 0; index < 96; index++) insert.run(index, "{}");
  });
  const originalTx = context.tx.bind(context);
  let inWriter = false;
  let reads = 0;
  vi.spyOn(context, "tx").mockImplementation((run) =>
    originalTx(() => {
      inWriter = true;
      try {
        return run();
      } finally {
        inWriter = false;
      }
    }),
  );
  const prepare = f.db.prepare.bind(f.db);
  vi.spyOn(f.db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (inWriter && sql.includes("substr(payload_json")) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        if (++reads === 2) throw new Error("injected scan failure");
        return all(...args);
      });
    }
    return statement;
  });
  await expect(f.storage.collectUnreferencedBlobs("w", { nowMs: 1_000 })).rejects.toThrow(
    "injected scan failure",
  );
  expect(reads).toBe(2);
  for (const sha of hashes) expect(f.storage.getBlob("w", sha)).not.toBeNull();
});
