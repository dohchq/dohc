import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import {
  cleanupLiveDeliveryFixtures,
  registered,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import type { StorageContext } from "./context.js";
import {
  keepReadLast,
  keptLiveJournalBytes,
  liveJournalCut,
  verifyJournalCut,
} from "./liveUpdateJournal.js";

afterEach(cleanupLiveDeliveryFixtures);

type Fixture = ReturnType<typeof registered>;
const JOURNAL = "sync_relay_live_update_journal";
const PROVENANCE = "sync_relay_live_update_struct_provenance";
const DAMAGED = /live update journal is damaged/;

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
function cutOf(f: Fixture) {
  const read = f.storage.readLiveUpdateJournalCut({ document: f.input.evidence.document });
  if (read.kind !== "cut") throw new Error("The journal was not read.");
  return read.cut;
}
const kept = (f: Fixture) => keptLiveJournalBytes(f.storage as StorageContext);
const cursorOf = (f: Fixture, delivery: string) =>
  Number(
    f.raw.prepare(`SELECT journal_cursor FROM ${JOURNAL} WHERE delivery_id=?`).get(delivery)!
      .journal_cursor,
  );
/** Sets one column of one stored row behind the journal's back. Throws if the store refuses it. */
const store = (f: Fixture, cursor: number, column: string, value: unknown) =>
  f.write((db) =>
    db
      .prepare(`UPDATE ${JOURNAL} SET ${column}=? WHERE journal_cursor=?`)
      .run(value as string | number | Uint8Array | null, cursor),
  );
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

it("hands out the cut a read that decodes every row gives, after each row is added", () => {
  const f = registered({ deployment: true });
  try {
    expect(handed(f)).toEqual(decoded(f));
    for (let index = 0; index < 24; index++) {
      const before = index ? cutOf(f) : undefined;
      commit(f, index, index % 3 === 0);
      const first = cutOf(f);
      expect({ kind: "cut", cut: first }, `row ${index}`).toEqual(decoded(f));
      // Rows read before are not decoded again: their metadata is the very object handed before.
      for (const [at, row] of (before?.suffix ?? []).entries())
        expect(first.suffix[at]!.metadata, `row ${at} after row ${index}`).toBe(row.metadata);
      expect(cutOf(f).suffix.at(-1)!.metadata).toBe(first.suffix.at(-1)!.metadata);
    }
    expect(cutOf(f).suffix).toHaveLength(24);
    expect(kept(f)).toBeGreaterThan(0);
  } finally {
    f.close();
  }
});

it("decodes a row again once any column it was read with changes, and refuses what a first read refuses", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 5; index++) commit(f, index, true);
    const rows = ["kept-0", "kept-2", "kept-4"].map((delivery) => cursorOf(f, delivery));
    const original = (cursor: number) =>
      f.raw.prepare(`SELECT * FROM ${JOURNAL} WHERE journal_cursor=?`).get(cursor)!;
    const columns = Object.keys(original(rows[1]!));
    expect(columns.length).toBeGreaterThan(25);
    const before = handed(f);
    expect(handed(f)).toEqual(before);
    const outcomes = { refused: 0, changed: 0, same: 0 };
    /** Sets each column to values unlike its own, and gives the columns the store let none into. */
    const change = (columns: readonly string[]) =>
      columns.filter((column) => {
        let stored = 0;
        for (const cursor of rows) {
          const was = original(cursor)[column];
          // Values of every kind a column can hold, each unlike what it holds now.
          const others: unknown[] = [
            typeof was === "number" ? was + 1 : 7,
            typeof was === "string" ? `${was.slice(0, -1)}${was.endsWith("0") ? "1" : "0"}` : "x",
            "0".repeat(64),
            "[]",
            "{}",
            JSON.stringify([{ clientId: 999, startClock: 0, endClock: 1 }]),
            null,
            was instanceof Uint8Array ? Uint8Array.from(was, (byte) => byte ^ 1) : Uint8Array.of(1),
          ];
          for (const other of others) {
            try {
              store(f, cursor, column, other);
            } catch {
              // The store itself refuses this value for this column.
              continue;
            }
            stored += 1;
            const now = decoded(f);
            const step = `${column} of row ${cursor} set to ${String(other).slice(0, 24)}`;
            expect(handed(f), step).toEqual(now);
            // And again, now that the changed row is the one kept.
            expect(handed(f), `${step}, read again`).toEqual(now);
            if ("threw" in now) outcomes.refused += 1;
            else if (JSON.stringify(now) === JSON.stringify(before)) outcomes.same += 1;
            else outcomes.changed += 1;
            // A row whose own number changed is found under its new one.
            store(f, column === "journal_cursor" ? (other as number) : cursor, column, was);
            expect(handed(f), `${step}, put back`).toEqual(before);
          }
        }
        return stored === 0;
      });
    const refusedByTheStore = change(columns);
    expect(refusedByTheStore).toContain("journal_cursor");
    expect(refusedByTheStore.length).toBeLessThan(10);
    // With its checks off, as a file changed by something else, the store takes those too.
    const db = (f.storage as StorageContext).db;
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("PRAGMA ignore_check_constraints=ON");
    expect(change(refusedByTheStore)).toEqual([]);
    db.exec("PRAGMA ignore_check_constraints=OFF");
    db.exec("PRAGMA foreign_keys=ON");
    // They end every way: a row refused, a row that decodes otherwise, and a row that decodes
    // the same from a column no decoded row shows.
    expect(outcomes.refused).toBeGreaterThan(60);
    expect(outcomes.changed).toBeGreaterThan(40);
    expect(outcomes.same).toBeGreaterThan(0);
    // Two columns at once, in two rows.
    store(f, rows[0]!, "received_at_ms", 11);
    store(f, rows[2]!, "principal_id", "someone");
    store(f, rows[2]!, "accepting_host_epoch", 3);
    expect(handed(f)).toEqual(decoded(f));
    expect(handed(f)).not.toEqual(before);
  } finally {
    f.close();
  }
});

it("decodes a row again once its provenance rows change", () => {
  const range = (f: Fixture, delivery: string) =>
    f.raw
      .prepare(`SELECT client_id,start_clock,end_clock FROM ${PROVENANCE} WHERE journal_cursor=?`)
      .get(cursorOf(f, delivery))!;
  const add = (f: Fixture, delivery: string, client: number, start: number, end: number) =>
    f.write((db) =>
      db
        .prepare(
          `INSERT INTO ${PROVENANCE}(workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock,end_clock,journal_cursor)
           SELECT workspace_id,main_version_id,object_id,lineage_claim_id,?,?,?,journal_cursor FROM ${JOURNAL} WHERE delivery_id=?`,
        )
        .run(client, start, end, delivery),
    );
  /** Sets one column of the provenance rows of one row, with the store's own checks off. */
  const set =
    (column: string, value: string | number, where = "") =>
    (f: Fixture) => {
      const db = (f.storage as StorageContext).db;
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec("PRAGMA ignore_check_constraints=ON");
      f.write((tx) =>
        tx
          .prepare(`UPDATE ${PROVENANCE} SET ${column}=? WHERE journal_cursor=? ${where}`)
          .run(value, cursorOf(f, "kept-2")),
      );
    };
  // What is stored before the rows are first kept, what changes after, and how a read then ends.
  const changes: Record<
    string,
    { before?: (f: Fixture) => void; change: (f: Fixture) => void; ends: string }
  > = {
    "a range of another editor": { change: (f) => add(f, "kept-2", 999, 0, 1), ends: "changed" },
    // A range that touches the one the last row added, with seed coverage to match: a row is
    // never stored with two ranges that touch.
    "a seed range beside its own": {
      change: (f) => {
        const own = range(f, "kept-4");
        const client = Number(own.client_id),
          end = Number(own.end_clock);
        add(f, "kept-4", client, end, end + 1);
        store(
          f,
          cursorOf(f, "kept-4"),
          "seed_first_seen_json",
          JSON.stringify([{ clientId: client, startClock: end, endClock: end + 1 }]),
        );
      },
      ends: "refused",
    },
    "a range that ends later": {
      change: (f) =>
        f.write((db) =>
          db
            .prepare(`UPDATE ${PROVENANCE} SET end_clock=end_clock+1 WHERE journal_cursor=?`)
            .run(cursorOf(f, "kept-2")),
        ),
      ends: "changed",
    },
    // The row then holds two ranges that touch.
    "a range of an earlier row moved to this one": {
      change: (f) =>
        f.write((db) =>
          db
            .prepare(`UPDATE ${PROVENANCE} SET journal_cursor=? WHERE journal_cursor=?`)
            .run(cursorOf(f, "kept-2"), cursorOf(f, "kept-1")),
        ),
      ends: "refused",
    },
    "no ranges": {
      change: (f) =>
        f.write((db) =>
          db.prepare(`DELETE FROM ${PROVENANCE} WHERE journal_cursor=?`).run(cursorOf(f, "kept-2")),
        ),
      ends: "changed",
    },
    // As many ranges as before, and one column of one of them another value.
    "a range under another workspace": {
      change: set("workspace_id", "elsewhere"),
      ends: "refused",
    },
    "a range under another version": { change: set("main_version_id", "other"), ends: "refused" },
    "a range under another object": { change: set("object_id", "another"), ends: "refused" },
    "a range under another lineage": {
      change: set("lineage_claim_id", "f".repeat(64)),
      ends: "refused",
    },
    "a range under another editor's id": { change: set("client_id", 424_242), ends: "changed" },
    "a second range that starts later": {
      before: (f) => add(f, "kept-2", 999, 10, 20),
      change: set("start_clock", 11, "AND client_id=999"),
      ends: "changed",
    },
    "a second range that ends earlier": {
      before: (f) => add(f, "kept-2", 999, 10, 20),
      change: set("end_clock", 19, "AND client_id=999"),
      ends: "changed",
    },
  };
  for (const [name, { before: prepare, change, ends }] of Object.entries(changes)) {
    const f = registered({ deployment: true });
    try {
      for (let index = 0; index < 5; index++) commit(f, index, true);
      prepare?.(f);
      const before = handed(f);
      expect(before, name).toMatchObject({ kind: "cut" });
      expect(handed(f), name).toEqual(before);
      change(f);
      const now = decoded(f);
      expect(handed(f), name).toEqual(now);
      expect(handed(f), `${name}, read again`).toEqual(now);
      expect(
        "threw" in now
          ? "refused"
          : JSON.stringify(now) === JSON.stringify(before)
            ? "same"
            : "changed",
        name,
      ).toBe(ends);
    } finally {
      f.close();
    }
  }
});

it("refuses a first-version row that gains a context once it is kept, as a first read does", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 3; index++) commit(f, index);
    // A row as the first canonical version stored it: no snapshot, context, deletions or seed.
    f.write((db) =>
      db
        .prepare(
          `UPDATE ${JOURNAL} SET canonical_version=1, author_snapshot_json=NULL, author_context_json=NULL,
             first_seen_deletes_json='[]', checkpoint_coverage_json=NULL, seed_first_seen_json='[]'
           WHERE delivery_id='kept-1'`,
        )
        .run(),
    );
    const first = handed(f);
    expect(first).toEqual(decoded(f));
    expect(first).toMatchObject({ kind: "cut" });
    expect(handed(f)).toEqual(first);
    store(f, cursorOf(f, "kept-1"), "author_context_json", "{}");
    expect(decoded(f)).toMatchObject({ threw: expect.stringMatching(DAMAGED) });
    expect(handed(f)).toEqual(decoded(f));
  } finally {
    f.close();
  }
});

it("hands each caller its own rows and bytes, with the same frozen metadata", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 3; index++) commit(f, index);
    // A commit captured before another caller changes what it was handed.
    const update = f.update("title", "Changed");
    const mine = f.capture(update, "mine");
    const theirs = cutOf(f);
    const row = theirs.suffix[1]!;
    const bytes = Uint8Array.from(row.bytes);
    expect(mine.cutToken.suffix[1]).not.toBe(row);
    expect(mine.cutToken.suffix[1]!.bytes).not.toBe(row.bytes);
    expect(theirs.checkpoint.bytes).not.toBe(mine.cutToken.checkpoint.bytes);
    // The metadata is one object for every caller, frozen through.
    expect(mine.cutToken.suffix[1]!.metadata).toBe(row.metadata);
    expect(Object.isFrozen(row.metadata)).toBe(true);
    expect(Object.isFrozen(row.metadata.accepted.receipt)).toBe(true);
    expect(Object.isFrozen(row.metadata.accepted.binding.selectorPaths)).toBe(true);
    expect(Object.isFrozen(row.metadata.firstSeen[0])).toBe(true);
    expect(() => {
      (row.metadata.accepted as { receivedAtMs: number }).receivedAtMs = 1;
    }).toThrow(TypeError);
    // The other caller changes its bytes, and what the array says of itself.
    row.bytes.fill(0);
    Object.defineProperty(row.bytes, "length", { value: 0 });
    Object.defineProperty(row.bytes, "byteLength", {
      get() {
        throw new Error("not for reading");
      },
    });
    Object.setPrototypeOf(theirs.suffix[2]!.bytes, null);
    (theirs.suffix[0] as { cursor: number }).cursor = 99;
    // Mine is as it was handed, and its commit is taken.
    expect(mine.cutToken.suffix[1]!.bytes).toEqual(bytes);
    expect(mine.cutToken.suffix[1]!.bytes.length).toBe(bytes.length);
    expect(f.storage.commitLiveUpdateJournal(mine).result.kind).toBe("accepted");
    // The next caller is handed clean arrays again.
    const next = cutOf(f);
    expect(next.suffix[1]!.bytes).toEqual(bytes);
    expect(next.suffix[1]!.bytes.length).toBe(bytes.length);
    expect(Object.getPrototypeOf(next.suffix[2]!.bytes)).toBe(Uint8Array.prototype);
    expect(next.suffix[0]!.cursor).not.toBe(99);
    expect({ kind: "cut", cut: next }).toEqual(decoded(f));
  } finally {
    f.close();
  }
});

it("refuses a commit whose cut is no longer the one it was handed", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 3; index++) commit(f, index);
    const update = f.update("title", "Changed");
    const changes: Record<string, (cut: ReturnType<typeof cutOf>) => unknown> = {
      "a row's bytes changed": (cut) => (cut.suffix[1]!.bytes.fill(0), cut),
      "two rows swapped": (cut) => {
        const rows = cut.suffix as unknown[];
        [rows[0], rows[1]] = [rows[1], rows[0]];
        return cut;
      },
      "a row's digest changed": (cut) => {
        (cut.suffix[1] as { digest: string }).digest = "0".repeat(64);
        return cut;
      },
      "a row with other metadata of the same shape": (cut) => {
        (cut.suffix as unknown[])[1] = {
          ...cut.suffix[1]!,
          metadata: structuredClone(cut.suffix[0]!.metadata),
        };
        return cut;
      },
      "a row dropped": (cut) => ((cut.suffix as unknown[]).pop(), cut),
      "the cut behind a proxy": (cut) => new Proxy(cut, {}),
      "a row behind a getter": (cut) => {
        const row = cut.suffix[1]!;
        Object.defineProperty(cut.suffix, 1, { get: () => row, enumerable: true });
        return cut;
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      const input = f.capture(update, `changed ${name}`);
      const cutToken = change(input.cutToken) as typeof input.cutToken;
      expect(() => f.storage.commitLiveUpdateJournal({ ...input, cutToken }), name).toThrow();
      expect(f.journalRows().journal, name).toHaveLength(3);
    }
    // A copy the caller made itself is checked row by row against the store, and taken.
    const copied = f.capture(update, "copied");
    expect(
      f.storage.commitLiveUpdateJournal({ ...copied, cutToken: structuredClone(copied.cutToken) })
        .result.kind,
    ).toBe("accepted");
    expect(f.journalRows().journal).toHaveLength(4);
    expect(handed(f)).toEqual(decoded(f));
  } finally {
    f.close();
  }
});

it("keeps only rows of a read that was verified, and counts what each row holds", () => {
  const f = registered({ deployment: true });
  try {
    const rows = 150;
    for (let index = 0; index < rows; index++) commit(f, index);
    const before = handed(f);
    const held = kept(f);
    const original = f.raw.prepare(`SELECT selector_paths_json FROM ${JOURNAL} LIMIT 1`).get()!;
    expect(held).toBeGreaterThan(0);
    // A row whose bytes no longer match its digest: the read is refused, and nothing of it kept.
    const cursor = cursorOf(f, "kept-3");
    const bytes = f.raw
      .prepare(`SELECT update_bytes FROM ${JOURNAL} WHERE journal_cursor=?`)
      .get(cursor)!.update_bytes as Uint8Array;
    store(f, cursor, "update_bytes", new Uint8Array(1024 * 1024));
    expect(handed(f)).toMatchObject({ threw: expect.stringMatching(DAMAGED) });
    expect(handed(f)).toEqual(decoded(f));
    expect(kept(f)).toBe(held);
    store(f, cursor, "update_bytes", bytes);
    expect(handed(f)).toEqual(before);
    expect(kept(f)).toBe(held);
    // A list of paths on every row. What a row holds of it was measured at one byte a letter as
    // read and one more decoded, and twice that for letters past ASCII: it is counted for more.
    const paths = (count: number, part = "p".repeat(200)) =>
      JSON.stringify(
        [
          "docs",
          ...Array.from(
            { length: count },
            (_, at) => `docs/${String(at).padStart(3, "0")}/${`${part}/`.repeat(4)}n.md`,
          ),
        ].sort(),
      );
    const setPaths = (list: string) =>
      f.write((db) => db.prepare(`UPDATE ${JOURNAL} SET selector_paths_json=?`).run(list));
    const some = paths(9);
    setPaths(some);
    expect(handed(f)).toEqual(decoded(f));
    expect(handed(f)).toMatchObject({ kind: "cut" });
    expect(kept(f)).toBeGreaterThan(held + rows * 2 * some.length);
    const wide = paths(9, "中".repeat(80));
    setPaths(wide);
    expect(handed(f)).toEqual(decoded(f));
    expect(handed(f)).toMatchObject({ kind: "cut" });
    expect(kept(f)).toBeGreaterThan(held + rows * 4 * wide.length);
    expect(kept(f)).toBeLessThanOrEqual(32 * 1024 * 1024);
    // Many provenance ranges on one row: each was measured to hold 96 bytes, and is counted for
    // over a quarter more.
    setPaths(String(original.selector_paths_json));
    expect(handed(f)).toEqual(before);
    expect(kept(f)).toBe(held);
    const ranges = 20_000;
    f.write((db) => {
      const add = db.prepare(
        `INSERT INTO ${PROVENANCE}(workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock,end_clock,journal_cursor)
         SELECT workspace_id,main_version_id,object_id,lineage_claim_id,999,?,?,journal_cursor FROM ${JOURNAL} WHERE journal_cursor=?`,
      );
      for (let at = 0; at < ranges; at++) add.run(2 * at, 2 * at + 1, cursor);
    });
    expect(handed(f)).toEqual(decoded(f));
    expect(handed(f)).toMatchObject({ kind: "cut" });
    expect(kept(f) - held).toBeGreaterThan(1.25 * 96 * ranges);
    expect(kept(f) - held).toBeLessThan(2 * 96 * ranges);
    // The longest list a row may carry takes these rows past the bytes a store keeps. Then none
    // of the note's rows are kept, and every read decodes them.
    const most = paths(99);
    expect(rows * 3 * most.length).toBeGreaterThan(32 * 1024 * 1024);
    setPaths(most);
    expect(handed(f)).toEqual(decoded(f));
    expect(kept(f)).toBe(0);
    const read = handed(f);
    expect(read).toEqual(decoded(f));
    expect(read).toMatchObject({ kind: "cut" });
    expect(kept(f)).toBe(0);
  } finally {
    f.close();
  }
}, 120_000);

it("lets go of the notes read longest ago past eight notes or the bytes a store keeps", () => {
  const notes = new Map<string, readonly { bytes: number }[]>();
  const rows = (...bytes: number[]) => bytes.map((size) => ({ bytes: size }));
  const keep = (key: string, kept: readonly { bytes: number }[]) =>
    keepReadLast(notes, key, kept, 3, 100);
  keep("a", rows(10, 10));
  keep("b", rows(30));
  keep("c", rows());
  expect([...notes.keys()]).toEqual(["a", "b", "c"]);
  // A note read again is the one read last.
  keep("a", rows(10, 10, 10));
  expect([...notes.keys()]).toEqual(["b", "c", "a"]);
  // A fourth note costs the one read longest ago its place.
  keep("d", rows(5));
  expect([...notes.keys()]).toEqual(["c", "a", "d"]);
  // Past the bytes, the notes read longest ago go until the rest fit: here two of them.
  keep("e", rows(40, 40));
  expect([...notes.keys()]).toEqual(["d", "e"]);
  // Rows that alone pass the bytes are not kept, and cost no other note its place.
  keep("f", rows(60, 41));
  expect([...notes.keys()]).toEqual(["d", "e"]);
  // A kept note whose rows grew past the bytes is let go the same way.
  keep("e", rows(101));
  expect([...notes.keys()]).toEqual(["d"]);
  // At the bytes exactly, everything stays.
  keep("g", rows(95));
  expect([...notes.keys()]).toEqual(["d", "g"]);
});

it("reads on after a row becomes the checkpoint, with none of the rows before it", () => {
  const f = registered({ deployment: true });
  try {
    for (let index = 0; index < 6; index++) commit(f, index);
    const before = cutOf(f);
    expect(before.suffix).toHaveLength(6);
    // Enough authors for a checkpoint to be due at this row.
    const coverage = Array.from({ length: 960 }, (_, index) => ({
      author: { kind: "human", humanId: `person-${index}`, humanName: "Ana" },
      structRanges: [],
      deletionRanges: [],
    }));
    // The note as it was once that row was taken.
    const note = new Y.Doc({ gc: false });
    Y.applyUpdate(note, f.input.baselineBytes);
    for (const row of before.suffix.slice(0, 3)) Y.applyUpdate(note, row.bytes);
    const state = Y.encodeStateAsUpdate(note);
    note.destroy();
    f.write((db) =>
      db
        .prepare(
          `UPDATE ${JOURNAL} SET validation_checkpoint_bytes=?, validation_checkpoint_sha256=?,
             checkpoint_coverage_json=? WHERE delivery_id='kept-2'`,
        )
        .run(state, sha256(state), JSON.stringify(coverage)),
    );
    const after = handed(f);
    expect(after).toEqual(decoded(f));
    if (!("kind" in after) || after.kind !== "cut") throw new Error(JSON.stringify(after));
    expect(after.cut.checkpoint.cursor).toBe(before.suffix[2]!.cursor);
    expect(after.cut.suffix.map((row) => row.cursor)).toEqual(
      before.suffix.slice(3).map((row) => row.cursor),
    );
    expect(handed(f)).toEqual(after);
    commit(f, 6);
    expect(handed(f)).toEqual(decoded(f));
    expect(cutOf(f).suffix).toHaveLength(4);
  } finally {
    f.close();
  }
});
