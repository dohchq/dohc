import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, expect } from "vitest";

// Every change of the relay's database goes through its write owner: `storage.tx` or `storage.quietTx`. Without it, the
// change gets no commit number, and the test that made it fails here. A test may still change the database by itself,
// create its tables, or call an inner function that changes it. Not seen: `db.exec`, `iterate()`, a write inside
// `readTx`, a method made without `bindTo` that a test calls itself, and code that no test reaches.
const outsideOwner = ((globalThis as { outsideOwner?: string[] }).outsideOwner ??= []);
outsideOwner.length = 0;
const { prepare } = DatabaseSync.prototype;
if (prepare.name !== "prepareWatched")
  DatabaseSync.prototype.prepare = function prepareWatched(sql, ...options) {
    const statement = prepare.call(this, sql, ...options);
    if (!/^\s*(WITH\b.*\b)?(INSERT|UPDATE|DELETE|REPLACE)\s/is.test(sql)) return statement;
    for (const name of ["run", "get", "all"] as const) {
      const real = statement[name] as (...params: unknown[]) => unknown;
      statement[name] = ((...params: unknown[]) => {
        const owned = !this.isOpen || this.isTransaction;
        const callers = owned ? [] : new Error().stack!.replaceAll("\\", "/").split("\n");
        const at = callers.findIndex((line) => line.includes("/storage/preparedStatements.ts"));
        const near = callers.slice(at + 1, at + 4).join("\n");
        const byTest = /\.test(-helper)?\.ts|\/testing\/|\/schema\.ts/.test(near);
        // `storage.ts` and `bindTo` are the ways in for the rest of the relay, also when a test calls them.
        if (at > 0 && (!byTest || /\/src\/storage\.ts|\/storage\/context\.ts/.test(near)))
          outsideOwner.push(`${sql}\n${near}`);
        return real.apply(statement, params);
      }) as never;
    }
    return statement;
  };
const check = () => expect(outsideOwner.splice(0)).toEqual([]);
afterEach(check);
// What `beforeAll` returns runs last, after the file's own `afterAll`.
beforeAll(() => check);
