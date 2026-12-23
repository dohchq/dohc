import { constants, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { createKeyChangeCorrection } from "./key-changes.ts";

// Longer runs: KEY_CHANGE_CASES=100000 KEY_CHANGE_SEED=7 pnpm exec vitest run src/key-changes.test.ts
const CASES = Number(process.env.KEY_CHANGE_CASES ?? 1500);
const SEED = Number(process.env.KEY_CHANGE_SEED ?? 1);

function random(seed: number) {
  let state = seed >>> 0;
  return <T>(items: readonly T[]): T => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return items[Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * items.length)]!;
  };
}

const TEXT = [
  ..."a|A|a |b|B|é".split("|").map((key) => `'${key}'`),
  `'${"long".repeat(40)}'`,
  ...["61ff", "41ff", "61ff20"].map((bytes) => `CAST(x'${bytes}' AS TEXT)`),
];
const NUMBERS = ["0", "0.0", "-0.0", "1", "1.0", "2", "9007199254740992", "9007199254740993"];
// Each key's type, collation, and values that some keys store differently but treat as equal.
const KEYS: Array<[type: string, collation: string, values: string[], options?: string[]]> = [
  ["TEXT", "", TEXT],
  ["TEXT", " COLLATE NOCASE", TEXT],
  ["TEXT", " COLLATE RTRIM", TEXT],
  ["REAL", "", NUMBERS],
  ["ANY", "", [...NUMBERS, "'1'", "x'31'"]],
  ["ANY", " COLLATE NOCASE", [...TEXT, "x'61'", "1", "1.0"]],
  ["INTEGER", "", ["0", "1", "2", "3"]],
  ["INT", "", ["1", "-9223372036854775808", "-9223372036854775808.0"], ["", "WITHOUT ROWID"]],
  ["CHARINT", "", ["1", "-9223372036854775808", "-9223372036854775808.0"], [""]],
];

it("records every change so that a copy ends with the same rows or finds a conflict", () => {
  let corrected = 0;
  let conflicts = 0;
  let unusable = 0;
  for (let index = 0; index < CASES; index++) {
    const seed = SEED * 1_000_003 + index;
    const pick = random(seed);
    const [type, collation, values, options] = pick(KEYS);
    const second = pick([false, false, true]);
    const inKey = type === "TEXT" ? pick(["", "", " COLLATE NOCASE", " COLLATE BINARY"]) : "";
    const schema = `CREATE TABLE items(id ${type} NOT NULL${collation}, part INTEGER NOT NULL DEFAULT 0, value ANY,
      note TEXT DEFAULT 'note', PRIMARY KEY(id${inKey}${second ? ",part" : ""})) ${pick(options ?? ["STRICT", "STRICT, WITHOUT ROWID"])}`;
    const [host, before, copy, other] = [0, 1, 2, 3].map(() => new DatabaseSync(":memory:"));
    const all = [host!, before!, copy!, other!];
    const statements: string[] = [];
    try {
      const row = () =>
        `(${pick(values)},${pick(second ? [0, 1] : [0])},${pick(["1", "2.5", "NULL", "'x'", "x'00ff'", "CAST(x'61ff' AS TEXT)"])})`;
      const attempt = (db: DatabaseSync, sql: string) => {
        try {
          db.exec(sql);
        } catch (error) {
          if ((error as { errcode?: number }).errcode! % 256 !== 19) throw error;
        }
      };
      for (const db of all) db.exec(schema);
      for (let count = pick([1, 2, 3]); count > 0; count--) {
        const sql = `INSERT INTO items(id,part,value) VALUES${row()}`;
        statements.push(sql);
        for (const db of all) attempt(db, sql);
      }
      // The second change is made to what the first one gave each copy.
      for (const _ of [1, 2]) {
        statements.push("-- session");
        const session = host!.createSession();
        host!.exec("BEGIN");
        for (let count = pick([1, 1, 2, 3, 5]); count > 0; count--) {
          const where = pick(["", ` WHERE id=${pick(values)}`, ` WHERE id=${pick(values)}`]);
          const sql = pick([
            `UPDATE items SET id=${pick(values)}${where}`,
            `UPDATE items SET id=${pick(values)},value=${pick(["3", "'y'"])}${where}`,
            `UPDATE items SET value=${pick(["3", "'y'"])}${where}`,
            `DELETE FROM items${where}`,
            `INSERT INTO items(id,part,value) VALUES${row()}`,
            `INSERT OR REPLACE INTO items(id,part,value) VALUES${row()}`,
          ]);
          statements.push(sql);
          attempt(host!, sql);
        }
        host!.exec("COMMIT");
        const changeset = session.changeset();
        session.close();
        const columns = { items: ["id", "part", "value", "note"] };
        const context = `seed ${seed}\n${schema};\n${statements.join(";\n")}`;
        const correction = createKeyChangeCorrection(host!, ["items"], columns);
        const saved = correction.correct(changeset, () => before!);
        // SQLite can record the wrong row for such a key, which only the unchanged record shows by failing.
        if (collation && inKey && inKey !== collation) {
          expect(saved, context).toBe(changeset);
          break;
        }
        if (saved !== changeset) corrected++;
        const apply = (db: DatabaseSync, bytes: Uint8Array) => {
          try {
            return (
              !bytes.length ||
              db.applyChangeset(bytes, { onConflict: () => constants.SQLITE_CHANGESET_ABORT })
            );
          } catch {
            return false;
          }
        };
        before!.exec("SAVEPOINT raw");
        if (!apply(before!, changeset)) unusable++;
        before!.exec("ROLLBACK TO raw; RELEASE raw");
        expect(apply(copy!, saved), context).toBe(true);
        const rows = (db: DatabaseSync) =>
          db
            .prepare(
              "SELECT typeof(id) AS type, hex(id) AS key, quote(id) AS id, part, hex(value) || typeof(value) AS value, note FROM items ORDER BY 1,2,3,4",
            )
            .all();
        expect(rows(copy!), context).toEqual(rows(host!));
        expect(correction.holds(changeset, copy!), context).toBe(true);
        // A copy with something else in one of its rows, or an equal key there, finds a conflict or ends with the same
        // rows, unless the change left that row or column alone.
        const [first] = rows(before!);
        if (first) {
          const where = `WHERE typeof(id)='${first.type}' AND hex(id)='${first.key}' AND part=${first.part}`;
          for (const set of ["note='other'", ...values.map((value) => `id=${value}`)]) {
            other!.exec("SAVEPOINT copy");
            const equal =
              set === "note='other'" ||
              other!.prepare(`SELECT 1 FROM items ${where} AND ${set}`).get();
            if (equal) other!.exec(`UPDATE items SET ${set} ${where}`);
            const theirs = rows(other!).find(
              (row) => !rows(before!).some((mine) => isDeepStrictEqual(mine, row)),
            );
            if (theirs)
              for (const change of [changeset, saved]) {
                other!.exec("SAVEPOINT change");
                const own = correction.correct(change, () => other!);
                if (apply(other!, own) && (own === change || correction.holds(change, other!))) {
                  // A change to a row doesn't mention the columns it left alone.
                  const kept = rows(host!).map((row) =>
                    isDeepStrictEqual(row, first)
                      ? theirs
                      : theirs.note === "other" &&
                          [row.type, row.key, row.part].join() ===
                            [first.type, first.key, first.part].join()
                        ? { ...row, note: "other" }
                        : row,
                  );
                  const now = rows(other!);
                  const sorted = (all: unknown[]) => all.map((row) => JSON.stringify(row)).sort();
                  if (!isDeepStrictEqual(now, rows(host!)))
                    expect(sorted(now), `${context}\n-- copy has ${set}`).toEqual(sorted(kept));
                } else conflicts++;
                other!.exec("ROLLBACK TO change; RELEASE change");
              }
            other!.exec("ROLLBACK TO copy; RELEASE copy");
          }
        }
        // Correcting an already corrected change leaves it alone in effect.
        const again = correction.correct(saved, () => before!);
        expect(apply(before!, again), context).toBe(true);
        expect(rows(before!), context).toEqual(rows(host!));
        expect(apply(other!, saved), context).toBe(true);
      }
    } finally {
      for (const db of all) db.close();
    }
  }
  // SQLite's own record must have failed often enough for this to mean something.
  expect(unusable).toBeGreaterThan(CASES / 40);
  expect(conflicts).toBeGreaterThan(CASES / 10);
  expect(corrected).toBeGreaterThanOrEqual(unusable);
});
