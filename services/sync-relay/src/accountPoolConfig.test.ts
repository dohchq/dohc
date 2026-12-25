import { EventEmitter } from "node:events";
import { Pool, type PoolConfig } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACCOUNT_POOL_IDLE_MS } from "./accountPoolConfig";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("answers two queries 30 seconds apart on one database connection", async () => {
  let connections = 0;
  class FakeClient extends EventEmitter {
    // The pool closes a returned connection that can't take another query.
    _queryable = true;
    connect(done: (error: null) => void) {
      connections++;
      done(null);
    }
    query(_text: string, _values: unknown, done: (error: null, result: object) => void) {
      done(null, { rows: [] });
    }
    end(done: () => void) {
      done();
    }
  }
  const pool = new Pool({
    Client: FakeClient as unknown as PoolConfig["Client"],
    idleTimeoutMillis: ACCOUNT_POOL_IDLE_MS,
  });

  await pool.query("select 1");
  await vi.advanceTimersByTimeAsync(30_000);
  await pool.query("select 1");

  expect(connections).toBe(1);
  await pool.end();
});
