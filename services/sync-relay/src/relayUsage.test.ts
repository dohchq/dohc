import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { initializeRelayDeployment, openRelayDeployment } from "./relayDeployment";
import { formatRelayUsage, readRelayUsage } from "./relayUsage";
import { deletionScope } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { createDatasetFiles } from "./storage/datasetFiles";
import { createDatasetBlobStore } from "@dohc/app-backend-runtime/dataset-blobs";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Ten owners hold 100 to 1,000 bytes; owner-10 across two workspaces. owner-00 holds none. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dohc-relay-usage-"));
  const configPath = join(root, "deployment.json"),
    relayPath = join(root, "relay", "relay.sqlite");
  initializeRelayDeployment({ configPath, relayPath, continuityDirectory: join(root, "c") });
  const storage = openRelayDeployment(configPath).storage as StorageContext;
  // Foreign keys are off here, so a dataset file needs no dataset row.
  const writer = new DatabaseSync(relayPath, { enableForeignKeyConstraints: false });
  cleanups.push(() => {
    writer.close();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = writer.prepare(
    "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES (?, ?, 0)",
  );
  const blob = writer.prepare(
    "INSERT INTO sync_relay_blobs (workspace_id, sha256, byte_length, content) VALUES (?, ?, ?, zeroblob(?))",
  );
  const stored = (owner: string, id: string, bytes: number) => {
    workspace.run(id, owner);
    blob.run(id, id.padEnd(64, "0"), bytes, bytes);
  };
  workspace.run("ws-00", "owner-00");
  for (let n = 1; n <= 9; n++) stored(`owner-0${n}`, `ws-0${n}`, n * 100);
  stored("owner-10", "ws-10a", 400);
  stored("owner-10", "ws-10b", 600);
  writer.exec(`
    INSERT INTO sync_relay_direct_usage VALUES ('owner-01', 300), ('owner-02', 50), ('owner-03', 0);
    INSERT INTO sync_relay_direct_attachment_usage VALUES ('owner-01', 2048);
    INSERT INTO sync_relay_direct_attachments (attachment_id, uploader_user_id, filename, mime_type,
      byte_length, sha256, previewable, content, created_at_ms, expires_at_ms)
    VALUES ('a1', 'owner-03', 'a.png', 'image/png', 1000, '${"a".repeat(64)}', 0, zeroblob(1000), 0, 1),
      ('a2', 'owner-03', 'b.png', 'image/png', 24, '${"b".repeat(64)}', 0, zeroblob(24), 0, 1);`);
  return { root, relayPath, storage, writer };
}

it("reports owners with stored bytes, direct messages, contents and the database at one moment", async () => {
  const f = fixture();
  createDatasetFiles(
    f.storage,
    () => {},
    () => 0,
    createDatasetBlobStore({
      root: join(f.root, "blobs"),
      referenced: () => true,
      workspaces: () => [],
      busy: () => false,
    }),
  );
  // The bytes live outside the database; their row's metadata carries the length.
  f.writer.exec(`INSERT INTO sync_relay_dataset_files VALUES
    ('ws-01', 'd', 'f', 'p', 'app', 'r', '{"byteLength":64}', 0, NULL, 100)`);
  const usage = await readRelayUsage(f.relayPath);
  const { accounts, totals } = usage;
  expect(accounts.owners.map((owner) => owner.userId)).toEqual([
    "owner-10",
    ...[9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => `owner-0${n}`),
  ]);
  for (const owner of accounts.owners)
    expect(owner.bytes).toBe(deletionScope(f.storage, owner.userId, "x@example.test").storedBytes);
  expect(accounts).toMatchObject({
    messages: [
      { userId: "owner-01", bytes: 300 },
      { userId: "owner-02", bytes: 50 },
    ],
    attachments: [{ userId: "owner-01", bytes: 2048 }],
    staged: [{ userId: "owner-03", bytes: 1024 }],
  });
  expect(totals).toMatchObject({
    ownerCount: 11,
    workspaces: 12,
    blobs: 5500,
    datasetFiles: 64,
    directAttachments: 1024,
  });
  expect(usage.wal).toBeGreaterThan(0);
  expect(totals.pages * totals.pageSize).toBeGreaterThan(0);

  const report = formatRelayUsage(usage);
  expect(report).toContain(
    "percentiles by nearest rank: total 5500 bytes (5.4 KB), median 500 bytes, 90th percentile 900 bytes, largest 1000 bytes\n",
  );
  // Staged attachments are not counted, so file contents sit beside the counted total, not inside it.
  expect(report).toMatch(
    /\n {2}total \d+ bytes \([^)]+\), beside \d+ bytes \([^)]+\) counted toward storage limits\n/,
  );
  expect(report).not.toContain("owner-");
  expect(formatRelayUsage(usage, 2)).toContain(
    "Largest 2 owners by stored bytes:\n  owner-10 1000 bytes\n  owner-09 900 bytes",
  );
});

it("reads from a read-only directory while another connection writes, without dataset files", async () => {
  const f = fixture();
  expect(
    f.writer.prepare("SELECT 1 FROM sqlite_schema WHERE name='sync_relay_dataset_files'").get(),
  ).toBeUndefined();
  f.writer.exec("BEGIN IMMEDIATE");
  f.writer.prepare("UPDATE sync_relay_workspace_usage SET usage_bytes = 9999").run();
  const directory = dirname(f.relayPath);
  chmodSync(directory, 0o555);
  cleanups.push(() => chmodSync(directory, 0o755));
  const usage = await readRelayUsage(f.relayPath);
  f.writer.exec("COMMIT");
  expect(usage.accounts.owners[0]).toEqual({ userId: "owner-10", bytes: 1000 });
  expect(usage.totals.datasetFiles).toBe(0);
});
