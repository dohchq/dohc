import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { startLiveJournalCheck } from "./liveJournalCheck";
import type { SqliteDb } from "./types";

const key = ["workspace", "main", "object", "a".repeat(64)];
const document = {
  workspaceId: key[0],
  mainVersionId: key[1],
  objectId: key[2],
  lineageClaimId: key[3],
};
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) db.close();
});

function fixture(rows: number) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  // Only the columns the cold reader uses; the integration test uses the real relay schema.
  db.exec(`CREATE TABLE sync_relay_live_documents(workspace_id,main_version_id,object_id,lineage_claim_id,
    PRIMARY KEY(workspace_id,main_version_id,object_id,lineage_claim_id));
    CREATE TABLE sync_relay_live_update_journal(journal_cursor INTEGER PRIMARY KEY,workspace_id,main_version_id,object_id,lineage_claim_id);
    CREATE TABLE sync_relay_live_update_struct_provenance(workspace_id,main_version_id,object_id,lineage_claim_id,
    client_id,start_clock,end_clock,journal_cursor,PRIMARY KEY(workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock));
    CREATE TABLE sync_relay_live_document_baseline_ranges(workspace_id,main_version_id,object_id,lineage_claim_id,
    client_id,start_clock,end_clock,PRIMARY KEY(workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock));`);
  db.prepare("INSERT INTO sync_relay_live_documents VALUES(?,?,?,?)").run(...key);
  const journal = db.prepare("INSERT INTO sync_relay_live_update_journal VALUES(?,?,?,?,?)");
  const range = db.prepare(
    "INSERT INTO sync_relay_live_update_struct_provenance VALUES(?,?,?,?,?,?,?,?)",
  );
  for (let i = 0; i < rows; i++) {
    journal.run(i + 1, ...key);
    range.run(...key, 91, i, i + 1, i + 1);
  }
  return db as unknown as SqliteDb;
}

it("reports the first bad row without content and only once across scheduled passes", async () => {
  const db = fixture(256),
    report = vi.fn();
  // Two rows overlap.
  db.exec("UPDATE sync_relay_live_update_struct_provenance SET end_clock=3 WHERE start_clock=0");
  vi.useFakeTimers();
  const check = startLiveJournalCheck(db, report);
  try {
    await vi.advanceTimersByTimeAsync(1100);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]).toEqual([
      "[sync-relay] live journal damaged",
      {
        document,
        firstBadRow: {
          source: "provenance",
          clientId: 91,
          startClock: 1,
          endClock: 2,
          journalCursor: 2,
        },
        previousRow: {
          source: "provenance",
          clientId: 91,
          startClock: 0,
          endClock: 3,
          journalCursor: 1,
        },
      },
    ]);
    await vi.advanceTimersByTimeAsync(86_400_100);
    expect(report).toHaveBeenCalledTimes(1);
    check.close();
    const restarted = startLiveJournalCheck(db, report);
    try {
      await vi.advanceTimersByTimeAsync(1100);
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      restarted.close();
    }
  } finally {
    check.close();
  }
});
