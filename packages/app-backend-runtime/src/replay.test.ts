import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { replayThroughShadow } from "./replay.ts";

it("replays changed records in a workspace folder nested past 300 characters", () => {
  const parent = mkdtempSync(join(tmpdir(), "dohc-replay-"));
  let workspaceRoot = parent;
  while (workspaceRoot.length < 300) workspaceRoot = join(workspaceRoot, "a nested folder");
  const directory = join(
    workspaceRoot,
    ".dohc",
    "local",
    "datasets",
    "workers",
    "worker-00000000-0000-4000-8000-000000000001",
  );
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    mkdirSync(directory, { recursive: true });
    const schema =
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE); INSERT INTO items VALUES(1,'a'),(2,'b');";
    source.exec(schema);
    target.exec(schema);
    const session = source.createSession();
    try {
      source.exec(
        "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
      );
      replayThroughShadow(
        target,
        {
          directory,
          tables: ["items"],
          changeset: session.changeset(),
          databaseBytes: 16 * 1024 * 1024,
        },
        () => {},
      );
    } finally {
      session.close();
    }
    expect(target.prepare("SELECT * FROM items ORDER BY id").all()).toEqual([
      { id: 1, value: "b" },
      { id: 2, value: "a" },
    ]);
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    source.close();
    target.close();
    rmSync(parent, { recursive: true, force: true });
  }
});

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

it("keeps canonical constraints when a changeset's final rows are invalid", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-invalid-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    source.exec(
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO items VALUES(1,'a'),(2,'b')",
    );
    target.exec(
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE); INSERT INTO items VALUES(1,'a'),(2,'b')",
    );
    const session = source.createSession();
    try {
      source.exec("UPDATE items SET value='a' WHERE id=2");
      expect(() =>
        replayThroughShadow(
          target,
          {
            directory,
            tables: ["items"],
            changeset: session.changeset(),
            databaseBytes: 16 * 1024 * 1024,
          },
          () => {},
        ),
      ).toThrow();
    } finally {
      session.close();
    }
    expect(target.prepare("SELECT * FROM items ORDER BY id").all()).toEqual([
      { id: 1, value: "a" },
      { id: 2, value: "b" },
    ]);
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("restores accepted CHECK decisions without reevaluating them and reenables checks afterward", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-check-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  let allowed = true;
  try {
    source.function("accepted", () => 1);
    target.function("accepted", () => (allowed ? 1 : 0));
    const schema =
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE CHECK(accepted())); INSERT INTO items VALUES(1,'a'),(2,'b');";
    source.exec(schema);
    target.exec(schema);
    const session = source.createSession();
    try {
      source.exec(
        "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
      );
      allowed = false;
      replayThroughShadow(
        target,
        {
          directory,
          tables: ["items"],
          changeset: session.changeset(),
          databaseBytes: 16 * 1024 * 1024,
        },
        () => {},
      );
      expect(target.prepare("SELECT * FROM items ORDER BY id").all()).toEqual([
        { id: 1, value: "b" },
        { id: 2, value: "a" },
      ]);
      expect(() => target.exec("INSERT INTO items VALUES(3,'c')")).toThrow("CHECK");
    } finally {
      session.close();
    }
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reports its step while it copies and rebuilds rows, so the host sees progress", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-heartbeat-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    const schema =
      "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE); INSERT INTO items SELECT x,'v'||x FROM (WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2500) SELECT x FROM n);";
    source.exec(schema);
    target.exec(schema);
    const session = source.createSession(),
      steps: string[] = [];
    try {
      source.exec(
        "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='v1' WHERE id=2; UPDATE items SET value='v2' WHERE id=1;",
      );
      replayThroughShadow(
        target,
        {
          directory,
          tables: ["items"],
          changeset: session.changeset(),
          databaseBytes: 16 * 1024 * 1024,
        },
        () => {},
        { progress: (step) => steps.push(step), datasetCheck: (_bytes, run) => run() },
      );
    } finally {
      session.close();
    }
    // 2,500 rows report each phase again after rows 1,000 and 2,000.
    expect(steps.filter((step) => step === "copying the dataset for the replay")).toHaveLength(3);
    expect(
      steps.filter((step) => step === "rebuilding the dataset from the replay copy"),
    ).toHaveLength(3);
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("defers a shadow event's foreign-key scan to its replay chunk", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-chunk-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    const schema =
      "CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE,parent INTEGER REFERENCES parents(id)); INSERT INTO parents VALUES(1); INSERT INTO items VALUES(1,'a',1),(2,'b',1);";
    source.exec(schema);
    target.exec(schema);
    const session = source.createSession();
    try {
      source.exec(
        "UPDATE items SET value='temp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
      );
      const prepare = vi.spyOn(target, "prepare");
      replayThroughShadow(
        target,
        {
          directory,
          tables: ["parents", "items"],
          changeset: session.changeset(),
          databaseBytes: 16 * 1024 * 1024,
          checkForeignKeys: false,
        },
        () => {},
      );
      expect(prepare.mock.calls.filter(([sql]) => sql === "PRAGMA foreign_key_check")).toHaveLength(
        0,
      );
      expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      prepare.mockRestore();
    } finally {
      session.close();
    }
    expect(target.prepare("SELECT id,value FROM items ORDER BY id").all()).toEqual([
      { id: 1, value: "b" },
      { id: 2, value: "a" },
    ]);
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("scopes shadow staging and rebuild to tables touched by the changeset while preserving FK and table allowlist checks", () => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-scope-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    const schema = `
      CREATE TABLE parents(id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT UNIQUE, parent INTEGER REFERENCES parents(id));
      CREATE TABLE untouched(id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      INSERT INTO parents VALUES(1, 'p1');
      INSERT INTO items VALUES(1, 'a', 1), (2, 'b', 1);
      INSERT INTO untouched VALUES(1, 'keep-1'), (2, 'keep-2');
    `;
    source.exec(schema);
    target.exec(schema);

    // 1. Only `items` conflicts: `parents` and `untouched` must NOT be deleted or rebuilt.
    const session = source.createSession();
    try {
      source.exec(
        "UPDATE items SET value='tmp' WHERE id=1; UPDATE items SET value='a' WHERE id=2; UPDATE items SET value='b' WHERE id=1;",
      );
      const execSpy = vi.spyOn(target, "exec");
      replayThroughShadow(
        target,
        {
          directory,
          tables: ["parents", "items", "untouched"],
          changeset: session.changeset(),
          databaseBytes: 16 * 1024 * 1024,
        },
        () => {},
      );
      const deletes = execSpy.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => sql.startsWith("DELETE FROM "));
      expect(deletes).toEqual(['DELETE FROM "items"']);
      execSpy.mockRestore();
    } finally {
      session.close();
    }
    expect(target.prepare("SELECT id,value FROM items ORDER BY id").all()).toEqual([
      { id: 1, value: "b" },
      { id: 2, value: "a" },
    ]);
    expect(target.prepare("SELECT id,body FROM untouched ORDER BY id").all()).toEqual([
      { id: 1, body: "keep-1" },
      { id: 2, body: "keep-2" },
    ]);

    // 2. Foreign key violation referencing an untouched table is still caught.
    const badFkSource = new DatabaseSync(":memory:");
    try {
      badFkSource.exec(schema);
      badFkSource.exec("PRAGMA foreign_keys=OFF;");
      const badSession = badFkSource.createSession();
      try {
        badFkSource.exec("UPDATE items SET parent=999 WHERE id=1;");
        expect(() =>
          replayThroughShadow(
            target,
            {
              directory,
              tables: ["parents", "items", "untouched"],
              changeset: badSession.changeset(),
              databaseBytes: 16 * 1024 * 1024,
            },
            () => {},
          ),
        ).toThrow("foreign key");
      } finally {
        badSession.close();
      }
    } finally {
      badFkSource.close();
    }

    // 3. A changeset touching an unapproved table still rejects cleanly.
    const extraSource = new DatabaseSync(":memory:");
    try {
      extraSource.exec("CREATE TABLE forbidden_tbl(id INTEGER PRIMARY KEY, v TEXT);");
      const extraSession = extraSource.createSession();
      try {
        extraSource.exec("INSERT INTO forbidden_tbl VALUES(1, 'x');");
        expect(() =>
          replayThroughShadow(
            target,
            {
              directory,
              tables: ["parents", "items", "untouched"],
              changeset: extraSession.changeset(),
              databaseBytes: 16 * 1024 * 1024,
            },
            () => {},
          ),
        ).toThrow("cannot reapply");
      } finally {
        extraSession.close();
      }
    } finally {
      extraSource.close();
    }
  } finally {
    source.close();
    target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Replays a swap of two unique values, which copies every record of the table, and returns the source and the copy.
function swapped(schema: string, targetSchema = schema) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-replay-swap-"));
  const source = new DatabaseSync(":memory:"),
    target = new DatabaseSync(":memory:");
  try {
    source.exec(schema);
    target.exec(targetSchema);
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
  ["UTF-8", ""],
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

it("keeps text in a database that doesn't store it as UTF-8", () => {
  const rows = swapped(`PRAGMA encoding='UTF-16le';
    CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE,other TEXT) STRICT;
    INSERT INTO items VALUES(1,'a','x'),(2,'b','hello \uFFFD');`);
  expect(rows.target).toEqual(rows.source);
});

it.each([
  ["with as many columns as SQLite can change", 995, 995, "CAST(x'ff' AS TEXT)"],
  ["with more columns than the change", 0, 1500, "'\uFFFD'"],
])("replays a table %s", (_, sourceColumns, targetColumns, other) => {
  const items = (count: number) =>
    `CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT UNIQUE,other TEXT${Array.from(
      { length: count },
      (_, index) => `,c${index} TEXT DEFAULT 'x'`,
    ).join("")}) STRICT; INSERT INTO items(id,value,other) VALUES(1,'a',${other}),(2,'b','y');`;
  const rows = swapped(items(sourceColumns), items(targetColumns));
  expect(rows.target).toEqual(rows.source);
});
