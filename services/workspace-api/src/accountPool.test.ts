import { EventEmitter } from "node:events";
import { ACCOUNT_POOL } from "@dohc/workspace-auth/accountPool";
import { accountStoreGuard } from "@dohc/workspace-auth/accountStore";
import { Pool, type PoolConfig } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createReadinessProbe, REQUIRED_TABLES } from "./readiness";

// The interval in docker-compose.self-host.yml, which scripts/self-host-compose.test.mjs checks.
const HEALTH_CHECK_MS = 30_000;

let opened = 0;
let statements: string[] = [];

/** Stands in for a Postgres connection. The pool, its guard and the readiness probe are the real ones. */
class Client extends EventEmitter {
  _queryable = true;
  connect(done: (error: null) => void) {
    opened++;
    done(null);
  }
  ref() {}
  unref() {}
  end(done?: () => void) {
    this._queryable = false;
    done?.();
  }
  query(query: string | { text: string }, _values?: unknown, done?: Function) {
    const text = typeof query === "string" ? query : query.text;
    statements.push(text);
    const rows = text.includes("current_setting")
      ? [{ mode: "on", fsync: "on", standbys: "" }]
      : text.includes("set_config")
        ? [{ mode: "on" }]
        : text.includes("to_regclass")
          ? REQUIRED_TABLES.map((name) => ({ name }))
          : [];
    if (done) return void done(null, { rows });
    return Promise.resolve({ rows });
  }
}

const openPool = () =>
  new Pool({
    ...ACCOUNT_POOL,
    onConnect: accountStoreGuard(undefined, (message) => {
      throw new Error(message);
    }),
    Client: Client as unknown as PoolConfig["Client"],
  });
const setupStatements = () => statements.filter((text) => !text.includes("to_regclass"));

beforeEach(() => {
  opened = 0;
  statements = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

test("health checks on an idle server share one database connection", async () => {
  const pool = openPool();
  const ready = createReadinessProbe(pool);
  for (let check = 0; check < 20; check++) {
    expect((await ready()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(HEALTH_CHECK_MS);
  }
  expect(opened).toBe(1);
  expect(setupStatements()).toHaveLength(4);
  await pool.end();
});

test("a connection opened after a quiet spell is checked again, and shutdown does not wait for an idle one", async () => {
  const pool = openPool();
  const ready = createReadinessProbe(pool);
  await ready();
  const guard = setupStatements();
  await vi.advanceTimersByTimeAsync(ACCOUNT_POOL.idleTimeoutMillis);
  expect(pool.totalCount).toBe(0);
  await ready();
  expect(opened).toBe(2);
  expect(setupStatements()).toEqual([...guard, ...guard]);

  // The clock stands still here, so this would hang if the pool waited for the idle time to pass.
  expect(pool.idleCount).toBe(1);
  await pool.end();
  expect(pool.totalCount).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
