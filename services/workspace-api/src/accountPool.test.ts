import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import { accountStoreGuard } from "@dohc/workspace-auth/accountStore";
import { Pool, type PoolConfig } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ACCOUNT_POOL, closeTimedOutConnections } from "./accountPool";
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

/** Stands in for the network and Postgres, which never answers the statement "hang". The `pg` client is the real one. */
class PostgresSocket extends Duplex {
  keepAlive: unknown[] = [];
  setNoDelay() {}
  setKeepAlive(...settings: unknown[]) {
    this.keepAlive = settings;
  }
  ref() {}
  unref() {}
  connect() {
    process.nextTick(() => this.emit("connect"));
  }
  override _read() {}
  override _write(message: Buffer, _encoding: string, done: () => void) {
    const kind = String.fromCharCode(message[0]!);
    const answer =
      kind === "X"
        ? null
        : kind === "\0"
          ? "R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I"
          : "C\0\0\0\x0dSELECT 1\0Z\0\0\0\x05I";
    if (!message.includes("hang")) process.nextTick(() => this.push(answer));
    done();
  }
}

test("a connection whose statement timed out is closed on release, and the others stay", async () => {
  const sockets: PostgresSocket[] = [];
  const pool = new Pool({
    ...ACCOUNT_POOL,
    stream: () => sockets[sockets.push(new PostgresSocket()) - 1],
  });
  closeTimedOutConnections(pool);
  const [stuck, healthy] = await Promise.all([pool.connect(), pool.connect()]);
  const timedOut = expect(stuck.query("hang")).rejects.toThrow("Query read timeout");
  await vi.advanceTimersByTimeAsync(ACCOUNT_POOL.query_timeout);
  await timedOut;

  // As Kysely does: without the error.
  stuck.release();
  expect(pool.totalCount).toBe(1);
  await pool.query("select 1");
  expect(sockets).toHaveLength(3);
  healthy.release();
  expect(pool.idleCount).toBe(2);
  expect(sockets.map((socket) => socket.destroyed)).toEqual([true, false, false]);
  expect(sockets.map((socket) => socket.keepAlive)).toEqual(sockets.map(() => [true, 10_000]));
  await pool.end();
});
