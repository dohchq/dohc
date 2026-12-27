import { Duplex } from "node:stream";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ACCOUNT_POOL, closeTimedOutConnections } from "./accountPool";
import { CREDENTIAL_FENCE_RETRY_MS, createPostgresCredentialFence } from "./credentialFence";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Stands in for the network and Postgres, which never answers the statement "hang". The `pg` client is the real one. */
class PostgresSocket extends Duplex {
  /** Whether the network lost the connection without telling either end. */
  dropped = false;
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
    if (!this.dropped && !message.includes("hang")) process.nextTick(() => this.push(answer));
    done();
  }
}

function openPool() {
  const sockets: PostgresSocket[] = [];
  const pool = new Pool({
    ...ACCOUNT_POOL,
    stream: () => sockets[sockets.push(new PostgresSocket()) - 1],
  });
  closeTimedOutConnections(pool);
  return { pool, sockets };
}

test("a connection whose statement timed out is closed on release, and the others stay", async () => {
  const { pool, sockets } = openPool();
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
  expect(sockets.map((socket) => socket.keepAlive)).toEqual(sockets.map(() => [true, 1_000]));
  await pool.end();
});

test("the credential fence lets go of a dropped connection after the time limit, to listen again or to close", async () => {
  const { pool, sockets } = openPool();
  await pool.query("select 1");
  sockets[0]!.dropped = true;
  const onDown = vi.fn();
  const onUp = vi.fn();
  const listening = createPostgresCredentialFence(pool).listen({ onChange() {}, onDown, onUp });
  await vi.advanceTimersByTimeAsync(ACCOUNT_POOL.query_timeout);
  expect(onDown).toHaveBeenCalledTimes(1);
  expect(onUp).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(CREDENTIAL_FENCE_RETRY_MS);
  expect(onUp).toHaveBeenCalledTimes(1);

  sockets[1]!.dropped = true;
  const closed = listening.close().then(() => pool.end());
  await vi.advanceTimersByTimeAsync(ACCOUNT_POOL.query_timeout);
  await closed;
  expect(onDown).toHaveBeenCalledTimes(1);
  expect(sockets.map((socket) => socket.destroyed)).toEqual([true, true]);
});
