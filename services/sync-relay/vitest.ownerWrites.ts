import { DatabaseSync } from "node:sqlite";
import { afterEach, expect } from "vitest";

// Every change of the relay's database goes through its write owner: `storage.tx` or `storage.quietTx`. Without it, the
// change gets no commit number. A test may still change the database by itself, create its tables, or call an inner
// function that changes it.
const outsideOwner = ((globalThis as { outsideOwner?: string[] }).outsideOwner ??= []);
const { prepare } = DatabaseSync.prototype;
if (prepare.name !== "prepareWatched")
  DatabaseSync.prototype.prepare = function prepareWatched(sql, ...options) {
    const statement = prepare.call(this, sql, ...options);
    if (!/^\s*(WITH\b.*\b)?(INSERT|UPDATE|DELETE|REPLACE)\s/is.test(sql)) return statement;
    for (const name of ["run", "get", "all"] as const) {
      const real = statement[name] as (...params: unknown[]) => unknown;
      statement[name] = ((...params: unknown[]) => {
        const callers = this.isTransaction
          ? []
          : new Error().stack!.replaceAll("\\", "/").split("\n");
        const at = callers.findIndex((line) => line.includes("/storage/preparedStatements.ts"));
        const near = callers.slice(at + 1, at + 4).join("\n");
        if (at > 0 && !/\.test\.ts|\/testing\/|\/schema\.ts/.test(near))
          outsideOwner.push(`${sql}\n${near}`);
        return real.apply(statement, params);
      }) as never;
    }
    return statement;
  };
afterEach(() => expect(outsideOwner.splice(0)).toEqual([]));
