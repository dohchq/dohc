import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import {
  cleanupLiveDeliveryFixtures,
  registered,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import type { StorageContext } from "./context.js";
import { keepReadLast, liveJournalCut, verifyJournalCut } from "./liveUpdateJournal.js";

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

it("decodes a row again once its provenance rows change", () => {
  // What changes once the rows are kept, and how a read then ends.
  const changes: Record<string, { change: (f: Fixture) => void; ends: string }> = {
    "a range that ends later": {
      change: (f) =>
        f.write((db) =>
          db
            .prepare(`UPDATE ${PROVENANCE} SET end_clock=end_clock+1 WHERE journal_cursor=?`)
            .run(cursorOf(f, "kept-2")),
        ),
      ends: "changed",
    },
    "no ranges": {
      change: (f) =>
        f.write((db) =>
          db.prepare(`DELETE FROM ${PROVENANCE} WHERE journal_cursor=?`).run(cursorOf(f, "kept-2")),
        ),
      ends: "changed",
    },
    // As many ranges as before, one of them another note's, stored with the store's own checks off.
    "a range under another object": {
      change: (f) => {
        const db = (f.storage as StorageContext).db;
        db.exec("PRAGMA foreign_keys=OFF");
        db.exec("PRAGMA ignore_check_constraints=ON");
        f.write((tx) =>
          tx
            .prepare(`UPDATE ${PROVENANCE} SET object_id='another' WHERE journal_cursor=?`)
            .run(cursorOf(f, "kept-2")),
        );
      },
      ends: "refused",
    },
  };
  for (const [name, { change, ends }] of Object.entries(changes)) {
    const f = registered({ deployment: true });
    try {
      for (let index = 0; index < 5; index++) commit(f, index, true);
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
      "a row with other metadata of the same shape": (cut) => {
        (cut.suffix as unknown[])[1] = {
          ...cut.suffix[1]!,
          metadata: structuredClone(cut.suffix[0]!.metadata),
        };
        return cut;
      },
      "a row dropped": (cut) => ((cut.suffix as unknown[]).pop(), cut),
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
