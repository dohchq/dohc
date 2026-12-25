import { EventEmitter } from "node:events";
import { replaceUnanswered } from "@dohc/workspace-auth/accountStore";
import { Pool, type PoolConfig } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACCOUNT_POOL } from "./accountPoolConfig";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** The relay's pool on a database whose first connections can go silent. */
function relayPool() {
  const database = { connections: 0, silent: 0 };
  class FakeClient extends EventEmitter {
    // The pool closes a returned connection that can't take another query.
    _queryable = true;
    _activeQuery: object | null = null;
    readonly number = ++database.connections;
    connect(done: (error: null) => void) {
      done(null);
    }
    query(
      query: string | { query_timeout: number },
      _values?: unknown,
      done?: (error: Error | null, result?: object) => void,
    ) {
      const answer = new Promise<object>((resolve, reject) => {
        if (this.number > database.silent) return resolve({ rows: [] });
        this._activeQuery = {};
        const wait = typeof query === "string" ? ACCOUNT_POOL.query_timeout : query.query_timeout;
        setTimeout(() => reject(new Error("Query read timeout")), wait);
      });
      if (!done) return answer;
      answer.then(
        (result) => done(null, result),
        (error) => done(error),
      );
    }
    end(done?: () => void) {
      done?.();
    }
  }
  const pool = new Pool({
    Client: FakeClient as unknown as PoolConfig["Client"],
    ...ACCOUNT_POOL,
  });
  replaceUnanswered(pool);
  return { pool, database };
}

it("answers two queries 30 seconds apart on one database connection", async () => {
  const { pool, database } = relayPool();

  await pool.query("select 1");
  await vi.advanceTimersByTimeAsync(30_000);
  await pool.query("select 1");

  expect(database.connections).toBe(1);
  await pool.end();
});

it("answers on a new connection when the quiet ones have gone silent", async () => {
  const { pool, database } = relayPool();

  await Promise.all([1, 2, 3].map(() => pool.query("select 1")));
  database.silent = 3;
  await vi.advanceTimersByTimeAsync(30_000);
  const answer = pool.query("select 1");
  await vi.advanceTimersByTimeAsync(1_000);

  expect((await answer).rows).toEqual([]);
  expect([database.connections, pool.totalCount]).toEqual([4, 1]);
  await pool.end();
});
