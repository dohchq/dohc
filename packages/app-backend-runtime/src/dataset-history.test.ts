import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { initializeDatasetAttribution } from "./dataset-automation-claims.ts";
import { readDatasetHistory } from "./dataset-history.ts";
import { createDatasetJournal } from "./journal.ts";

const scope = { workspaceId: "workspace", datasetId: "orders" };
const key = [scope.workspaceId, scope.datasetId];
const opened: DatabaseSync[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

interface Change {
  revision: number;
  /** Rules that change nothing, as a host restore writes, stay out of History. */
  kind: "record" | "rules" | "unchanged rules";
  recordedAtMs: number | null;
}

/** A journal holding these changes, oldest first. The last one is the newest saved revision. */
function journal(changes: Change[]) {
  const db = new DatabaseSync(":memory:");
  opened.push(db);
  createDatasetJournal({ db, transaction: (run) => run() });
  initializeDatasetAttribution(db);
  const event = db.prepare(
    "INSERT INTO dohc_dataset_events VALUES(?,?,?,'','','epoch','rules','p','Edit','owner',?,'','{}',x'01','','[]',?,1)",
  );
  const checkpoint = db.prepare(
    "INSERT INTO dohc_dataset_checkpoint_history VALUES(?,?,?,?,?,'','','{}',4096,'','')",
  );
  const time = db.prepare("INSERT INTO dohc_dataset_checkpoint_times VALUES(?,?,?,?)");
  const automation = db.prepare(
    "INSERT INTO dohc_dataset_automation_revisions VALUES(?,?,?,'automation',1,1)",
  );
  const actor = db.prepare("INSERT INTO dohc_dataset_revision_actors VALUES(?,?,?,?,1)");
  const rules = (hash: string) => JSON.stringify({ approvedRevisionHash: hash });
  const current = changes.findLast((change) => change.kind !== "record");
  for (const change of changes) {
    const { revision, kind, recordedAtMs } = change;
    if (kind === "record") {
      event.run(...key, revision, String(revision), recordedAtMs);
      if (revision % 3 === 0) automation.run(...key, revision);
      else actor.run(...key, revision, '{"kind":"owner","userId":"me"}');
      continue;
    }
    if (recordedAtMs !== null) time.run(...key, revision, recordedAtMs);
    const before = kind === "rules" ? "before" : "after";
    if (change !== current) checkpoint.run(...key, revision, rules("after"), rules(before));
    else
      db.prepare(
        "INSERT INTO dohc_dataset_journals VALUES(?,?,'epoch','after','','','{}',?,'',1,4096,'','',?,'',?)",
      ).run(...key, changes.at(-1)!.revision, revision, rules(before));
  }
  return db;
}

it("pages through record and rule changes newest first, at every page size", () => {
  const changes = Array.from({ length: 40 }, (_, index): Change => {
    const revision = index + 1;
    const kind = revision % 12 === 0 ? "unchanged rules" : revision % 5 === 0 ? "rules" : "record";
    return { revision, kind, recordedAtMs: kind !== "record" && revision < 20 ? null : revision };
  });
  const db = journal(changes);
  const shown = changes.filter((change) => change.kind !== "unchanged rules").reverse();
  for (const metadataOnly of [false, true])
    for (const limit of [1, 2, 7, shown.length - 1, shown.length, 100]) {
      const seen = [];
      for (let before: number | null = Number.MAX_SAFE_INTEGER; before !== null;) {
        const page = readDatasetHistory(db, scope, undefined, before, limit, metadataOnly);
        const rest = shown.filter((change) => change.revision < before!);
        expect(page.entries).toHaveLength(Math.min(limit, rest.length));
        if (metadataOnly && rest[0]!.recordedAtMs === null)
          expect(page.olderRecordedAtMs).toBe(
            rest.find((change) => change.recordedAtMs !== null)!.recordedAtMs,
          );
        seen.push(...page.entries);
        before = page.nextBeforeRevision;
      }
      expect(seen).toMatchObject(
        shown.map(({ revision, kind, recordedAtMs }) => ({
          revision,
          recordedAtMs,
          operation: kind === "record" ? "Edit" : "Fields and rules",
          ...(kind === "record" && revision % 3 === 0
            ? { automation: { automationId: "automation" } }
            : {}),
          ...(kind === "record" && revision % 3 !== 0 && !metadataOnly
            ? { actor: { kind: "owner" } }
            : {}),
        })),
      );
    }
});

it("reads no more changes for a page of a long History than of a short one", () => {
  const changesRead = (length: number, limit: number, metadataOnly: boolean) => {
    // Undated newest changes make the summary look for the newest dated one, past all of them.
    const db = journal(
      Array.from({ length: length * 2 }, (_, index): Change => ({
        revision: index + 1,
        kind: index % 2 || index >= length ? "rules" : "record",
        recordedAtMs: index < length ? index + 1 : null,
      })),
    );
    // The query calls one of these for each change it reads.
    let read = 0;
    db.function("json_array_length", (value) => (read++, JSON.parse(String(value)).length));
    db.function("json_extract", (value, path) => {
      read++;
      return JSON.parse(String(value))[String(path).slice(2)];
    });
    const page = readDatasetHistory(db, scope, undefined, length * 2 + 1, limit, metadataOnly);
    expect(page.entries).toHaveLength(limit);
    if (metadataOnly) expect(page.olderRecordedAtMs).toBe(length);
    return read;
  };
  for (const metadataOnly of [false, true])
    for (const limit of [1, 50]) {
      const short = changesRead(200, limit, metadataOnly);
      expect(short).toBeGreaterThan(0);
      expect(changesRead(2000, limit, metadataOnly)).toBe(short);
    }
});
