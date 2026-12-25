import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { replayThroughShadow } from "./replay.ts";

it("rolls back canonical rows and cursor when the recovery commit fails", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-fault-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    const schema =
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE); INSERT INTO items VALUES(1,'a'),(2,'b');";
    source.exec(schema);
    target.exec(schema + "CREATE TABLE cursor(revision INTEGER); INSERT INTO cursor VALUES(0)");
    const session = source.createSession();
    try {
      source.exec(
        "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
      );
      expect(() =>
        replayThroughShadow(
          target,
          {
            directory,
            tables: ["items"],
            changeset: session.changeset(),
            databaseBytes: 16 * 1024 * 1024,
          },
          () => {
            target.exec("UPDATE cursor SET revision=1");
            throw Error("commit failed");
          },
        ),
      ).toThrow("commit failed");
    } finally {
      session.close();
    }
    expect(target.prepare("SELECT * FROM items ORDER BY id").all()).toEqual([
      { id: 1, value: "a" },
      { id: 2, value: "b" },
    ]);
    expect(target.prepare("SELECT revision FROM cursor").get()?.revision).toBe(0);
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Replays a swap of two unique values, which copies every record of the table, and returns the source and the copy.
function swapped(schema: string) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-swap-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    source.exec(schema);
    target.exec(schema);
    const session = source.createSession();
    source.exec(
      "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
    );
    const changeset = session.changeset();
    session.close();
    replayThroughShadow(
      target,
      { directory, tables: ["items"], changeset, databaseBytes: 16 * 1024 * 1024 },
      () => {},
    );
    const rows = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT id,typeof(value) AS type,hex(value) AS value,typeof(other) AS otherType,quote(other) AS other,hex(other) AS otherBytes FROM items ORDER BY id",
        )
        .all();
    return { source: rows(source), target: rows(target) };
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each([
  // JavaScript reads both of these as the same string.
  ["not UTF-8", ",(8,CAST(x'61ff' AS TEXT),x'61ff'),(9,CAST(x'61fe' AS TEXT),CAST(x'ff' AS TEXT))"],
  ["UTF-8 with a replacement character", ",(8,'a\uFFFD','\uFEFFb'),(9,'c2','after')"],
])("keeps every record's exact text and bytes when text is %s", (_, more) => {
  const rows =
    swapped(`CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE,other ANY) STRICT;
    INSERT INTO items VALUES(1,'a',NULL),(2,'b',1.0),(3,'c',x'61ff'),(4,'d',x''),(5,'',''),
      (6,CAST(x'610062' AS TEXT),9223372036854775807),(7,'é😀','1')${more};`);
  expect(rows.target).toEqual(rows.source);
});
