import { constants, DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createForeignKeyCheck } from "./foreign-key-check.ts";

// Longer runs: FOREIGN_KEY_CASES=100000 FOREIGN_KEY_SEED=7 pnpm exec vitest run src/foreign-key-check.test.ts
const CASES = Number(process.env.FOREIGN_KEY_CASES ?? 4000);
const SEED = Number(process.env.FOREIGN_KEY_SEED ?? 1);

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}
type Random = ReturnType<typeof random>;

const TYPES = ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC", "ANY"];
// Each list holds values that some column types or collations treat as equal, and others don't.
const LETTERS = ["'a'", "'A'", "'a '", "x'61'", "'b'", "NULL"];
const VALUES = [
  LETTERS,
  ["1", "1.0", "'1'", "'01'", "'1.0'", "' 1'", "x'31'", "2", "NULL"],
  ["1", "2", "3", "4", "NULL"],
  ["9007199254740993", "9007199254740992.0", "9007199254740992", "'9007199254740993'", "1"],
];
const TABLES = ["alpha", "Beta"];
const COLUMNS = ["id", "a", "b", "u"];

function randomSchema({ chance, pick }: Random, letters: boolean): string {
  // What a one-column key can name in each table. "" names its primary key without saying so.
  const keys = new Map<string, string[]>();
  const composites = new Set<string>();
  // Tables with a key that names a column twice.
  const repeats = new Map<string, string>();
  const alike = chance(0.6)
    ? pick(letters ? ["TEXT", "ANY"] : ["INTEGER", "TEXT", "ANY", "REAL"])
    : undefined;
  const collation = letters ? ` COLLATE ${pick(["NOCASE", "RTRIM"])}` : "";
  const collate = () => (chance(0.5) ? collation : "");
  return TABLES.map((name) => {
    const strict = chance(0.4);
    const type = () => alike ?? pick(strict ? TYPES.filter((type) => type !== "NUMERIC") : TYPES);
    const composite = chance(0.25);
    const generated = chance(0.25);
    const repeated = chance(0.15) ? pick(["UNIQUE(u,u)", "UNIQUE(a,a)"]) : "";
    // A primary key can compare text by another rule than its column.
    const rule = letters && chance(0.3) ? ` COLLATE ${pick(["BINARY", "NOCASE", "RTRIM"])}` : "";
    const columns = [
      `id ${type()} NOT NULL${collate()}`,
      `a ${type()}${collate()}`,
      `b ${type()}${composite ? " NOT NULL" : ""}${collate()}`,
      `u ${type()}${collate()}`,
      ...(generated ? [`g ${type()} GENERATED ALWAYS AS (u) ${pick(["STORED", "VIRTUAL"])}`] : []),
      `PRIMARY KEY(id${rule}${composite ? `${chance(0.2) ? " DESC" : ""},b` : ""})`,
      "UNIQUE(u)",
      "UNIQUE(u,a)",
      ...(generated ? ["UNIQUE(g)"] : []),
      ...(repeated ? [repeated] : []),
    ];
    if (composite) composites.add(name);
    if (repeated) repeats.set(name, repeated.replace("UNIQUE", ""));
    keys.set(name, [
      "u",
      ...(generated ? ["g"] : []),
      ...(composite ? [] : rule ? [""] : ["id", ""]),
    ]);
    const options = [strict ? "STRICT" : "", composite || chance(0.3) ? "WITHOUT ROWID" : ""];
    return { name, columns, options: options.filter(Boolean).join(",") };
  })
    .map(({ name, columns, options }) => {
      const rules = () =>
        pick(["", " ON DELETE CASCADE ON UPDATE CASCADE", " ON DELETE SET NULL"]) +
        pick(["", " DEFERRABLE INITIALLY DEFERRED"]);
      const parent = () => pick([...TABLES, "ALPHA", "beta"]);
      const canonical = (table: string) =>
        TABLES.find((name) => name.toLowerCase() === table.toLowerCase())!;
      const link = (from: string) => {
        const table = parent();
        const to = pick(keys.get(canonical(table))!);
        return `FOREIGN KEY(${from}) REFERENCES ${table}${to && `(${to})`}${rules()}`;
      };
      const all = [...columns, link(pick(["a", "b"]))];
      if (keys.get(name)!.includes("g") && chance(0.3)) all.push(link("g"));
      if (chance(0.3)) {
        const table = parent();
        const to = pick([
          "(u,a)",
          ...(composites.has(canonical(table)) ? [""] : []),
          ...(repeats.has(canonical(table)) ? ["(u,a)", repeats.get(canonical(table))!] : []),
        ]);
        all.push(`FOREIGN KEY(${pick(["a,b", "b,a", "a,a"])}) REFERENCES ${table}${to}`);
      }
      const index = (on: string) =>
        `CREATE INDEX ${name}_${on} ON ${name}(${on}${pick(["", "", ",u", on === "a" ? ",b" : ",a"])})${pick(["", "", "", ` WHERE ${on}=1`])};`;
      return `CREATE TABLE ${name}(${all.join(",")}) ${options};${chance(0.7) ? index("a") : ""}${chance(0.7) ? index("b") : ""}`;
    })
    .join("\n");
}

/** The columns a changeset records, which leave out generated ones. */
const columnsOf = (db: DatabaseSync, table: string) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => String(column.name));

/** No lookup among these statements may read a whole table. */
function expectNoScan(db: DatabaseSync, statements: string[], context?: string) {
  for (const sql of statements.filter((sql) => / AS [cp] WHERE /.test(sql)))
    for (const { detail } of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all())
      expect(detail, `${sql}\n${context}`).not.toMatch(/^SCAN (?!CONSTANT)/);
}

it(
  "gives the same answer as PRAGMA foreign_key_check for random schemas and changes",
  { timeout: 3_600_000 },
  () => {
    let held = 0;
    let broke = 0;
    let settled = 0;
    for (let round = 0; held + broke < CASES; round++) {
      const seed = SEED * 1_000_003 + round;
      const { chance, pick } = random(seed);
      // The writer makes the changes. The copy applies them, as a downloaded Collection does.
      const [writer, copy] = [1, 2].map(
        () => new DatabaseSync(":memory:", { enableForeignKeyConstraints: false }),
      ) as [DatabaseSync, DatabaseSync];
      try {
        const broken = (db: DatabaseSync, table = "") => {
          const check = db.prepare(`PRAGMA foreign_key_check${table && `(${table})`}`);
          check.setReadBigInts(true);
          return check.all();
        };
        const attempt = (sql: string) => {
          // A refused change leaves nothing behind.
          writer.exec("SAVEPOINT change");
          try {
            writer.exec(sql);
          } catch (error) {
            if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
            writer.exec("ROLLBACK TO change");
          }
          writer.exec("RELEASE change");
          return sql;
        };
        const values = pick(VALUES);
        const change = () => {
          const table = pick(TABLES);
          const row = `(id,b) IN (SELECT id,b FROM ${table} LIMIT 1 OFFSET ${pick([0, 1, 2, 3])})`;
          const kind = pick(["insert", "insert", "update", "delete"]);
          if (kind === "update")
            return `UPDATE ${table} SET ${pick(COLUMNS)}=${pick(values)} WHERE ${row}`;
          if (kind === "delete") return `DELETE FROM ${table} WHERE ${row}`;
          const verb = chance(0.1) ? "INSERT OR REPLACE" : "INSERT";
          return `${verb} INTO ${table}(${COLUMNS}) VALUES(${COLUMNS.map(() => pick(values))})`;
        };
        // Padding keeps the changes a small part of the data, so size alone never picks the whole check.
        const schema = `${randomSchema({ chance, pick }, values === LETTERS)}
          CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(1000000));`;
        writer.exec(schema);
        copy.exec(schema);
        const seeding = writer.createSession();
        for (let row = 0; row < 25; row++) attempt(change());
        // Every check starts from data whose keys hold.
        for (let rows = broken(writer); rows.length; rows = broken(writer))
          for (const { table, rowid } of rows)
            writer.exec(`DELETE FROM ${table}${rowid === null ? "" : ` WHERE rowid=${rowid}`}`);
        const apply = (changeset: Uint8Array) => {
          try {
            return copy.applyChangeset(changeset, {
              onConflict: () => constants.SQLITE_CHANGESET_ABORT,
            });
          } catch (error) {
            // A change that SQLite refuses with an error is not applied either.
            if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
            return false;
          }
        };
        if (!apply(seeding.changeset())) continue;
        seeding.close();
        const columns = Object.fromEntries(
          TABLES.map((table) => [table, columnsOf(writer, table)]),
        );
        const checks = [writer, copy].map((db) => createForeignKeyCheck(db, TABLES, columns));
        for (let batch = 0; batch < 6; batch++) {
          for (const db of [writer, copy]) db.exec("BEGIN");
          const statements: string[] = [];
          const changesets = Array.from({ length: pick([1, 1, 3]) }, () => {
            const session = writer.createSession();
            for (let count = pick([1, 1, 2, 4]); count > 0; count--)
              statements.push(attempt(change()));
            const changeset = session.changeset();
            session.close();
            return changeset;
          });
          const applied = changesets.every((changeset) => !changeset.length || apply(changeset));
          const holds = !broken(writer).length;
          for (const [index, db] of (applied ? [writer, copy] : [writer]).entries()) {
            const context = `seed ${seed}, database ${index}\n${schema}\n${statements.join(";\n")}`;
            const prepare = vi.spyOn(db, "prepare");
            const answer = checks[index]!.holdsAfter(changesets);
            const prepared = prepare.mock.calls.map(([sql]) => sql);
            prepare.mockRestore();
            if (!prepared.some((sql) => sql.includes("foreign_key_check"))) settled++;
            expectNoScan(db, prepared, context);
            expect(answer, context).toBe(!broken(db).length);
            for (const table of TABLES)
              expect(
                checks[index]!.holdsAfter(changesets, [table]),
                `${context}\nonly ${table}`,
              ).toBe(!broken(db, table).length);
          }
          if (holds) held++;
          else broke++;
          for (const db of [writer, copy]) db.exec(holds && applied ? "COMMIT" : "ROLLBACK");
        }
      } finally {
        writer.close();
        copy.close();
      }
    }
    // Each outcome, and the lookups on their own, must have come up often enough to mean something.
    expect(Math.min(held, broke, settled) / (held + broke)).toBeGreaterThan(0.1);
  },
);

it("reads every row when a conflict rule can remove a row the change doesn't name", () => {
  const schema = `
    CREATE TABLE parents(id INTEGER PRIMARY KEY, code TEXT UNIQUE ON CONFLICT REPLACE) STRICT;
    CREATE TABLE items(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents(id)) STRICT;
    CREATE INDEX items_parent ON items(parent);
    CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(1000000));`;
  const writer = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const copy = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    writer.exec(schema);
    copy.exec(`${schema} INSERT INTO parents VALUES(1,'x'); INSERT INTO items VALUES(1,1);`);
    const session = writer.createSession();
    writer.exec("INSERT INTO parents VALUES(2,'x')");
    const changeset = session.changeset();
    session.close();
    expect(copy.applyChangeset(changeset)).toBe(true);
    const check = createForeignKeyCheck(copy, ["parents", "items"], {
      parents: ["id", "code"],
      items: ["id", "parent"],
    });
    expect(check.holdsAfter([changeset])).toBe(false);
  } finally {
    writer.close();
    copy.close();
  }
});

it.each([
  {
    rule: "compares text by the parent's collation",
    parent: "id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE UNIQUE) STRICT",
    child: "id INTEGER PRIMARY KEY, code TEXT REFERENCES parents(code)) STRICT",
    rows: "INSERT INTO parents VALUES(1,'a'); INSERT INTO items VALUES(1,'A')",
    change: "DELETE FROM parents",
  },
  {
    rule: "converts to the parent's type",
    parent: "id INTEGER PRIMARY KEY, code INTEGER UNIQUE) STRICT",
    child: "id INTEGER PRIMARY KEY, code TEXT REFERENCES parents(code)) STRICT",
    rows: "INSERT INTO parents VALUES(1,5); INSERT INTO items VALUES(1,'05')",
    change: "DELETE FROM parents",
  },
  {
    rule: "converts an ANY column only outside STRICT",
    parent: "id INTEGER PRIMARY KEY, code ANY UNIQUE)",
    child: "id INTEGER PRIMARY KEY, code ANY REFERENCES parents(code)) STRICT",
    rows: "INSERT INTO parents VALUES(1,5); INSERT INTO items VALUES(1,'05')",
    change: "DELETE FROM parents",
  },
  {
    rule: "follows a generated parent key, which no changeset holds",
    parent:
      "id INTEGER PRIMARY KEY, base INTEGER, code INTEGER AS (base * 2) STORED UNIQUE) STRICT",
    child: "id INTEGER PRIMARY KEY, code INTEGER REFERENCES parents(code)) STRICT",
    rows: "INSERT INTO parents(id,base) VALUES(1,5); INSERT INTO items VALUES(1,10)",
    change: "UPDATE parents SET base=6",
  },
  {
    rule: "compares by a primary key's own collation",
    parent: "id TEXT NOT NULL COLLATE NOCASE, code INTEGER, PRIMARY KEY(id COLLATE BINARY))",
    child: "id INTEGER PRIMARY KEY, code TEXT REFERENCES parents)",
    rows: "INSERT INTO parents VALUES('a',1)",
    change: "INSERT INTO items VALUES(1,'A')",
  },
  {
    rule: "follows a unique key that names a column twice",
    parent: "id INTEGER PRIMARY KEY, a INTEGER, code INTEGER, UNIQUE(a,code), UNIQUE(a,a))",
    child:
      "id INTEGER PRIMARY KEY, code INTEGER, FOREIGN KEY(code,code) REFERENCES parents(a,code))",
    rows: "INSERT INTO parents VALUES(1,1,2); INSERT INTO items VALUES(1,1)",
    change: "DELETE FROM parents",
  },
  {
    rule: "follows a link to one column named twice",
    parent: "id INTEGER PRIMARY KEY, code INTEGER, UNIQUE(code,code))",
    child:
      "id INTEGER PRIMARY KEY, code INTEGER, other INTEGER, FOREIGN KEY(code,other) REFERENCES parents(code,code))",
    rows: "INSERT INTO parents VALUES(1,1); INSERT INTO items VALUES(1,1,2)",
    change: "DELETE FROM parents",
  },
  {
    rule: "follows a primary key that names a column twice",
    parent: "id INTEGER NOT NULL, code INTEGER, PRIMARY KEY(id,id))",
    child: "id INTEGER PRIMARY KEY, code INTEGER, FOREIGN KEY(code,code) REFERENCES parents)",
    rows: "INSERT INTO parents VALUES(1,1); INSERT INTO items VALUES(1,1)",
    change: "INSERT INTO items VALUES(2,2)",
  },
])("$rule", ({ parent, child, rows, change }) => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    db.exec(`CREATE TABLE parents(${parent}; CREATE TABLE items(${child}; CREATE INDEX links ON items(code);
      CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(1000000)); ${rows};`);
    const broken = () => db.prepare("PRAGMA foreign_key_check").all().length;
    expect(broken()).toBe(0);
    const session = db.createSession();
    db.exec(change);
    const changeset = session.changeset();
    session.close();
    expect(broken()).toBe(1);
    const check = createForeignKeyCheck(db, ["parents", "items"], {
      parents: columnsOf(db, "parents"),
      items: columnsOf(db, "items"),
    });
    expect(check.holdsAfter([changeset])).toBe(false);
  } finally {
    db.close();
  }
});

it("reads every row when a changed row is stored under another key than the change gave", () => {
  const schema = (type: string) => `
    CREATE TABLE parents(id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE items(id ${type} NOT NULL PRIMARY KEY, parent INTEGER REFERENCES parents(id)) STRICT;
    CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(1000000));`;
  const writer = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const copy = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    writer.exec(schema("INT"));
    copy.exec(schema("REAL"));
    const session = writer.createSession();
    writer.exec("INSERT INTO items VALUES(9007199254740993,1)");
    const changeset = session.changeset();
    session.close();
    expect(copy.applyChangeset(changeset)).toBe(true);
    const tables = { parents: ["id"], items: ["id", "parent"] };
    expect(createForeignKeyCheck(copy, Object.keys(tables), tables).holdsAfter([changeset])).toBe(
      false,
    );
  } finally {
    writer.close();
    copy.close();
  }
});

const wide = Array.from({ length: 1000 }, (_, index) => `k${index}`);
it.each([
  {
    shape: "a child primary key with its own collation",
    schema: `CREATE TABLE parents(id INTEGER PRIMARY KEY);
      CREATE TABLE items(id TEXT NOT NULL, parent INTEGER REFERENCES parents(id), PRIMARY KEY(id COLLATE NOCASE));`,
    rows: "INSERT INTO parents VALUES(1)",
    change: "INSERT INTO items VALUES('a',1)",
    scans: 1,
  },
  {
    shape: "a key that repeats a column its index doesn't lead with",
    schema: `CREATE TABLE parents(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, UNIQUE(a,b));
      CREATE TABLE items(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, FOREIGN KEY(a,a) REFERENCES parents(a,b));
      CREATE INDEX links ON items(b,a);`,
    rows: "INSERT INTO parents VALUES(1,1,1)",
    change: "DELETE FROM parents",
    scans: 1,
  },
  {
    shape: "a primary key too wide for one statement",
    schema: `CREATE TABLE parents(id INTEGER PRIMARY KEY);
      CREATE TABLE items(${wide.map((name) => `${name} INTEGER NOT NULL`).join()}, parent INTEGER REFERENCES parents(id), PRIMARY KEY(${wide.join()}));`,
    rows: "INSERT INTO parents VALUES(1)",
    change: `INSERT INTO items VALUES(${wide.map(() => 1).join()},1)`,
    scans: 1,
  },
  {
    shape: "a table named like a pragma",
    schema: `CREATE TABLE pragma_table_list(id INTEGER PRIMARY KEY);
      CREATE TABLE items(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES pragma_table_list(id));`,
    rows: "INSERT INTO pragma_table_list VALUES(1)",
    change: "INSERT INTO items VALUES(1,1)",
    scans: 0,
  },
  {
    shape: "a link to one column named twice",
    schema: `CREATE TABLE parents(id INTEGER PRIMARY KEY, a INTEGER, UNIQUE(a,a));
      CREATE TABLE items(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, FOREIGN KEY(a,b) REFERENCES parents(a,a));`,
    rows: "INSERT INTO parents VALUES(1,1)",
    change: "INSERT INTO items VALUES(1,1,2)",
    scans: 1,
  },
])("never looks up rows by scanning: $shape", ({ schema, rows, change, scans }) => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    db.exec(schema);
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
    const tables = names.map(({ name }) => String(name));
    const columns = Object.fromEntries(tables.map((table) => [table, columnsOf(db, table)]));
    db.exec(
      `CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(1000000)); ${rows};`,
    );
    const session = db.createSession();
    db.exec(change);
    const changeset = session.changeset();
    session.close();
    const prepare = vi.spyOn(db, "prepare");
    const holds = createForeignKeyCheck(db, tables, columns).holdsAfter([changeset]);
    // SQLite refuses to prepare a statement that is too large.
    const statements = prepare.mock.calls
      .filter((_, index) => prepare.mock.results[index]!.type === "return")
      .map(([statement]) => statement);
    prepare.mockRestore();
    expect(holds).toBe(true);
    expect(statements.filter((statement) => /foreign_key_check/.test(statement))).toHaveLength(
      scans,
    );
    expectNoScan(db, statements);
  } finally {
    db.close();
  }
});

it("looks up changed rows by index, and scans only where they can't settle a key", () => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    db.exec(`
      CREATE TABLE parents(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE indexed(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents(id)) STRICT;
      CREATE INDEX indexed_parent ON indexed(parent, id);
      CREATE TABLE plain(id INTEGER PRIMARY KEY, code TEXT REFERENCES parents(code)) STRICT;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000) INSERT INTO parents SELECT i,'p'||i FROM n;
      INSERT INTO indexed SELECT id,id FROM parents WHERE id<=1000;
      INSERT INTO plain SELECT id,code FROM parents WHERE id<=1000;`);
    const tables = ["parents", "indexed", "plain"];
    const check = createForeignKeyCheck(db, tables, {
      parents: ["id", "code"],
      indexed: ["id", "parent"],
      plain: ["id", "code"],
    });
    const scansAfter = (sql: string) => {
      db.exec("BEGIN");
      const session = db.createSession();
      db.exec(sql);
      const changeset = session.changeset();
      session.close();
      const prepare = vi.spyOn(db, "prepare");
      const holds = check.holdsAfter([changeset]);
      const statements = prepare.mock.calls.map(([statement]) => statement);
      prepare.mockRestore();
      expectNoScan(db, statements);
      db.exec("ROLLBACK");
      return {
        holds,
        scans: statements.filter((statement) => /foreign_key_check/.test(statement)),
      };
    };
    const plainScan = ['PRAGMA foreign_key_check("plain")'];
    expect(scansAfter("INSERT INTO indexed VALUES(5000,7)")).toEqual({ holds: true, scans: [] });
    expect(scansAfter("INSERT INTO indexed VALUES(5000,9999)")).toEqual({
      holds: false,
      scans: [],
    });
    expect(scansAfter("UPDATE plain SET code='p7' WHERE id=1")).toEqual({ holds: true, scans: [] });
    expect(scansAfter("DELETE FROM parents WHERE id=1")).toEqual({ holds: false, scans: [] });
    // Nothing indexes plain.code, so finding a removed code's children takes a scan of that one table.
    expect(scansAfter("DELETE FROM parents WHERE id=1500")).toEqual({
      holds: true,
      scans: plainScan,
    });
    expect(scansAfter("UPDATE parents SET code='new' WHERE id=1")).toEqual({
      holds: false,
      scans: plainScan,
    });
    // Changes to much of the data read all of it instead.
    expect(scansAfter("UPDATE indexed SET parent=parent+1").scans).toHaveLength(3);
  } finally {
    db.close();
  }
});
