import { afterEach, expect, it } from "vitest";
import {
  cleanupLiveDeliveryFixtures,
  registered,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import type { StorageContext } from "./context.js";
import { liveJournalCut, verifyJournalCut } from "./liveUpdateJournal.js";

afterEach(cleanupLiveDeliveryFixtures);

type Fixture = ReturnType<typeof registered>;
const JOURNAL = "sync_relay_live_update_journal";
const PROVENANCE = "sync_relay_live_update_struct_provenance";

function commit(f: Fixture, index: number, named = false) {
  const input = f.capture(f.update(`key-${index}`, `value-${index}`), `kept-${index}`);
  const result = f.storage.commitLiveUpdateJournal(
    named
      ? {
          ...input,
          trustedAccount: { accountId: "owner", name: "Owner" },
          metadata: { ...input.metadata, authorContext: { kind: "account", accountId: "owner" } },
        }
      : input,
  ).result;
  expect(result.kind).toBe("accepted");
}

/** What a read that decodes every row gives, or the error it throws. */
function decoded(f: Fixture) {
  try {
    const read = liveJournalCut(f.storage as StorageContext, f.input.evidence.document);
    if (read.kind === "cut") verifyJournalCut(read.cut);
    return read;
  } catch (error) {
    return { threw: String(error) };
  }
}
/** What the read a caller makes gives, or the error it throws. */
function handed(f: Fixture) {
  try {
    return f.storage.readLiveUpdateJournalCut({ document: f.input.evidence.document });
  } catch (error) {
    return { threw: String(error) };
  }
}

it("hands out the cut a read that decodes every row gives, after each row is added", () => {
  const f = registered({ deployment: true });
  try {
    expect(handed(f)).toEqual(decoded(f));
    for (let index = 0; index < 24; index++) {
      commit(f, index, index % 3 === 0);
      // The second read decodes no row again, and gives the same cut.
      for (let read = 0; read < 2; read++) expect(handed(f), `row ${index}`).toEqual(decoded(f));
    }
    const read = handed(f);
    if (!("kind" in read) || read.kind !== "cut") throw new Error("The journal was not read.");
    expect(read.cut.suffix).toHaveLength(24);
  } finally {
    f.close();
  }
});

it("decodes a row again once a column, a byte or a provenance row it was decoded from changes", () => {
  const cursorOf = (f: Fixture, delivery: string) =>
    Number(
      f.raw.prepare(`SELECT journal_cursor FROM ${JOURNAL} WHERE delivery_id=?`).get(delivery)!
        .journal_cursor,
    );
  const column = (name: string, value: string | number | Uint8Array | null) => (f: Fixture) =>
    f.write((db) =>
      db.prepare(`UPDATE ${JOURNAL} SET ${name}=? WHERE delivery_id='kept-2'`).run(value),
    );
  const changes: Record<string, (f: Fixture) => void> = {
    "another time received": column("received_at_ms", 4_242),
    "another delivery": column("delivery_id", "another-delivery"),
    "another digest": column("update_digest", "0".repeat(64)),
    "another byte of the same length": (f) => {
      const bytes = Uint8Array.from(
        f.raw.prepare(`SELECT update_bytes FROM ${JOURNAL} WHERE delivery_id='kept-2'`).get()!
          .update_bytes as Uint8Array,
      );
      bytes[bytes.length - 1]! ^= 1;
      column("update_bytes", bytes)(f);
    },
    "another host epoch": column("accepting_host_epoch", 2),
    "another principal": column("principal_id", "someone"),
    "a context it was not accepted with": column("author_context_json", "{}"),
    "nobody credited": column("author_snapshot_json", "[]"),
    "someone else credited": column(
      "author_snapshot_json",
      JSON.stringify([{ kind: "human", humanId: "other", humanName: "Other" }]),
    ),
    "seed coverage it does not hold": column(
      "seed_first_seen_json",
      JSON.stringify([{ clientId: 999, startClock: 0, endClock: 1 }]),
    ),
    "deletions it did not make": column(
      "first_seen_deletes_json",
      JSON.stringify([{ clientId: 999, startClock: 0, endClock: 1 }]),
    ),
    "checkpoint coverage": column("checkpoint_coverage_json", "[]"),
    "the first canonical version": column("canonical_version", 1),
    "a checkpoint's digest alone": column("validation_checkpoint_sha256", "0".repeat(64)),
    "another path": column("current_path", "docs/b.md"),
    "another fence": column("restore_fence_generation", 7),
    "a provenance row for a range it did not add": (f) =>
      f.write((db) =>
        db
          .prepare(
            `INSERT INTO ${PROVENANCE}(workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock,end_clock,journal_cursor)
             SELECT workspace_id,main_version_id,object_id,lineage_claim_id,999,0,1,journal_cursor FROM ${JOURNAL} WHERE delivery_id='kept-2'`,
          )
          .run(),
      ),
    "a provenance row that ends later": (f) =>
      f.write((db) =>
        db
          .prepare(`UPDATE ${PROVENANCE} SET end_clock=end_clock+1 WHERE journal_cursor=?`)
          .run(cursorOf(f, "kept-2")),
      ),
    "no provenance rows": (f) =>
      f.write((db) =>
        db.prepare(`DELETE FROM ${PROVENANCE} WHERE journal_cursor=?`).run(cursorOf(f, "kept-2")),
      ),
  };
  let refused = 0,
    changed = 0,
    stored = 0;
  for (const [name, change] of Object.entries(changes)) {
    const f = registered({ deployment: true });
    try {
      for (let index = 0; index < 5; index++) commit(f, index, true);
      // Read twice, so every row is kept as decoded.
      const before = handed(f);
      expect(handed(f)).toEqual(before);
      try {
        change(f);
      } catch {
        // The store itself refuses some of these, and then nothing changed.
        expect(handed(f), name).toEqual(before);
        continue;
      }
      stored += 1;
      const now = decoded(f);
      expect(handed(f), name).toEqual(now);
      // And again, now that the changed row is the one kept.
      expect(handed(f), `${name}, read again`).toEqual(now);
      if ("threw" in now) refused += 1;
      else if (JSON.stringify(now) !== JSON.stringify(before)) changed += 1;
    } finally {
      f.close();
    }
  }
  // Most are stored, and they end both ways: a row refused, and a row that decodes otherwise.
  expect(stored).toBeGreaterThanOrEqual(15);
  expect(refused).toBeGreaterThanOrEqual(3);
  expect(changed).toBeGreaterThanOrEqual(8);
});

it("hands callers frozen rows with their own bytes, which no caller's change carries into a later read", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 3; index++) commit(f, index);
    const document = f.input.evidence.document;
    const first = f.storage.readLiveUpdateJournalCut({ document });
    const second = f.storage.readLiveUpdateJournalCut({ document });
    if (first.kind !== "cut" || second.kind !== "cut") throw new Error("The journal was not read.");
    const row = first.cut.suffix[1]!;
    // The same row for every caller: frozen, with frozen metadata.
    expect(second.cut.suffix[1]).toBe(row);
    expect(Object.isFrozen(row)).toBe(true);
    expect(Object.isFrozen(row.metadata.accepted.receipt)).toBe(true);
    expect(Object.isFrozen(row.metadata.firstSeen)).toBe(true);
    expect(() => {
      (row.metadata.accepted as { receivedAtMs: number }).receivedAtMs = 1;
    }).toThrow(TypeError);
    // Everything else is the caller's own copy.
    expect(second.cut.checkpoint.bytes).not.toBe(first.cut.checkpoint.bytes);
    const bytes = Uint8Array.from(row.bytes);
    row.bytes.fill(0);
    // The journal's own bytes are untouched, and the next caller is handed them again.
    const third = f.storage.readLiveUpdateJournalCut({ document });
    if (third.kind !== "cut") throw new Error("The journal was not read.");
    expect(third.cut.suffix[1]!.bytes).toEqual(bytes);
    expect(third.cut.suffix[1]).not.toBe(row);
    expect(third).toEqual(decoded(f));
  } finally {
    f.close();
  }
});

it("refuses a commit whose cut's bytes its caller changed, and takes the next one", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 3; index++) commit(f, index);
    const update = f.update("title", "Changed");
    const input = f.capture(update, "changed-cut");
    input.cutToken.suffix[1]!.bytes.fill(0);
    // The cut no longer matches what was issued, so it is checked as any caller's own would be.
    expect(() => f.storage.commitLiveUpdateJournal(input)).toThrow();
    expect(f.journalRows().journal).toHaveLength(3);
    const again = f.capture(update, "unchanged-cut");
    expect(f.storage.commitLiveUpdateJournal(again).result.kind).toBe("accepted");
    expect(f.journalRows().journal).toHaveLength(4);
    expect(handed(f)).toEqual(decoded(f));
  } finally {
    f.close();
  }
});
