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

function fixture(rows = 0) {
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

it("reports clean journals silently, yields between bounded pages and documents, and cancels pending work", async () => {
  const db = fixture(1024),
    report = vi.fn();
  db.prepare("INSERT INTO sync_relay_live_documents VALUES(?,?,?,?)").run(
    ...key.slice(0, 2),
    "second",
    key[3],
  );
  const originalPrepare = db.prepare.bind(db),
    counts: number[] = [];
  const prepare = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = originalPrepare(sql);
    if (
      sql.includes("SELECT") &&
      /FROM sync_relay_live_(?:document_baseline_ranges|update_struct_provenance)/.test(sql)
    ) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = all(...args);
        if (rows.length) counts.push(rows.length);
        return rows;
      };
    }
    return statement;
  });
  vi.useFakeTimers();
  const check = startLiveJournalCheck(db, report);
  expect(prepare).not.toHaveBeenCalled(); // Starting the service does no database work.
  await vi.advanceTimersToNextTimerAsync();
  const reads = prepare.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  expect(counts).toEqual([128]);
  expect(vi.getTimerCount()).toBe(1); // More slices are pending after the first turn.
  let requestRan = false;
  setTimeout(() => {
    requestRan = true;
  }, 0);
  await vi.advanceTimersToNextTimerAsync();
  expect(requestRan).toBe(true);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1024);
  expect(Math.max(...counts)).toBe(128);
  expect(report).not.toHaveBeenCalled();
  expect(prepare.mock.calls.some(([sql]) => sql.includes("LIMIT 1"))).toBe(true);
  await vi.advanceTimersToNextTimerAsync();
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1024 + 128);
  check.close();
  const atClose = prepare.mock.calls.length,
    pagesAtClose = counts.length;
  await vi.advanceTimersByTimeAsync(86_400_000);
  expect(prepare).toHaveBeenCalledTimes(atClose);
  expect(counts).toHaveLength(pagesAtClose);
  expect(vi.getTimerCount()).toBe(0);
  expect(report).not.toHaveBeenCalled();
});

it.each(["overlap", "adjacency", "parent", "baseline", "boundary"])(
  "reports the first bad %s row without content and only once across scheduled passes",
  async (kind) => {
    const db = fixture(256),
      report = vi.fn();
    if (kind === "overlap")
      db.exec(
        "UPDATE sync_relay_live_update_struct_provenance SET end_clock=3 WHERE start_clock=0",
      );
    if (kind === "adjacency")
      db.exec(
        "UPDATE sync_relay_live_update_struct_provenance SET journal_cursor=1 WHERE start_clock=1",
      );
    if (kind === "parent")
      db.exec(
        "UPDATE sync_relay_live_update_journal SET workspace_id='wrong' WHERE journal_cursor=2",
      );
    if (kind === "baseline")
      db.prepare("INSERT INTO sync_relay_live_document_baseline_ranges VALUES(?,?,?,?,?,?,?)").run(
        ...key,
        91,
        1,
        2,
      );
    if (kind === "boundary")
      db.exec(
        "UPDATE sync_relay_live_update_struct_provenance SET end_clock=129 WHERE start_clock=127",
      );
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
            startClock: kind === "boundary" ? 128 : 1,
            endClock: kind === "boundary" ? 129 : 2,
            journalCursor: kind === "adjacency" ? 1 : kind === "boundary" ? 129 : 2,
          },
          previousRow: {
            source: kind === "baseline" ? "baseline" : "provenance",
            clientId: 91,
            startClock: kind === "boundary" ? 127 : kind === "baseline" ? 1 : 0,
            endClock:
              kind === "boundary" ? 129 : kind === "baseline" ? 2 : kind === "overlap" ? 3 : 1,
            journalCursor: kind === "baseline" ? null : kind === "boundary" ? 128 : 1,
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
  },
);

it("retries a transient page-read failure on the next daily pass and reports damage once", async () => {
  const db = fixture(2),
    report = vi.fn(),
    originalPrepare = db.prepare.bind(db);
  const read = vi.fn();
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = originalPrepare(sql),
      all = statement.all.bind(statement);
    if (sql.includes("FROM sync_relay_live_update_struct_provenance"))
      statement.all = (...args) => {
        read();
        if (read.mock.calls.length === 1)
          throw Object.assign(new Error("busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        return all(...args);
      };
    return statement;
  });
  vi.useFakeTimers();
  const check = startLiveJournalCheck(db, report);
  try {
    await vi.advanceTimersByTimeAsync(1100);
    expect(read).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toBe("[sync-relay] live journal unreadable");
    db.exec("UPDATE sync_relay_live_update_struct_provenance SET end_clock=3 WHERE start_clock=0");
    await vi.advanceTimersByTimeAsync(86_400_100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]?.[0]).toBe("[sync-relay] live journal damaged");
    expect(report.mock.calls[1]?.[1].document).toEqual(document);
    await vi.advanceTimersByTimeAsync(86_400_100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
  } finally {
    check.close();
  }
});
