import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountStoreGuard, requireStoredCommits } from "./accountStore";
import { DEV_POSTGRES_URL } from "./devPostgres";

// Real settings run against the dev Postgres, with a throwaway role and database. Without a reachable
// Postgres they skip, unless DOHC_REQUIRE_POSTGRES=1 makes that a failure. Server-wide settings are
// shared with other tests, so scripts/self-host/accounts.docker.test.mjs changes those on its own server.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const probe = new pg.Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: 30_000 });
let pgAvailable = false;
try {
  await probe.connect();
  await probe.end();
  pgAvailable = true;
} catch (error) {
  if (process.env.DOHC_REQUIRE_POSTGRES === "1") {
    throw new Error(`DOHC_REQUIRE_POSTGRES=1 but no Postgres is reachable at ${POSTGRES_URL}.`, {
      cause: error,
    });
  }
}

const guard = () =>
  accountStoreGuard(undefined, (text) => {
    throw new Error(text);
  });

describe.skipIf(!pgAvailable)("an account connection to a database with its own defaults", () => {
  const name = `durability_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(POSTGRES_URL);
  url.username = name;
  url.password = name;
  url.pathname = `/${name}`;
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: POSTGRES_URL });
    await admin.connect();
    await admin.query(`create role ${name} login password '${name}'`);
    await admin.query(`create database ${name} owner ${name}`);
  }, 60_000);

  afterAll(async () => {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query(`drop role if exists ${name}`);
    await admin.end();
  }, 60_000);

  async function guarded(work: (pool: pg.Pool) => Promise<void>, options?: string): Promise<void> {
    const pool = new pg.Pool({
      connectionString: url.href,
      max: 1,
      onConnect: guard(),
      ...(options ? { options } : {}),
    });
    pool.on("error", () => undefined);
    try {
      await work(pool);
    } finally {
      await pool.end();
    }
  }
  const setting = async (pool: pg.Pool) =>
    (await pool.query("select setting, source from pg_settings where name = 'synchronous_commit'"))
      .rows[0];

  it("raises off set on the database, and again after a reconnect", async () => {
    await admin.query(`alter database ${name} set synchronous_commit = off`);
    try {
      await guarded(async (pool) => {
        expect(await setting(pool)).toEqual({ setting: "local", source: "session" });
        const { rows } = await pool.query("select pg_backend_pid() as pid");
        await admin.query("select pg_terminate_backend($1, 5000)", [rows[0].pid]);
        await vi.waitFor(() => expect(pool.totalCount).toBe(0));
        expect(await setting(pool)).toEqual({ setting: "local", source: "session" });
        expect((await pool.query("select pg_backend_pid() as pid")).rows[0].pid).not.toBe(
          rows[0].pid,
        );
      });
    } finally {
      await admin.query(`alter database ${name} reset synchronous_commit`);
    }
  });

  it("keeps remote_apply and holds it for the connection", async () => {
    await admin.query(`alter database ${name} set synchronous_commit = remote_apply`);
    try {
      await guarded(async (pool) =>
        expect(await setting(pool)).toEqual({ setting: "remote_apply", source: "session" }),
      );
    } finally {
      await admin.query(`alter database ${name} reset synchronous_commit`);
    }
  });
});

/** A connection that reports these settings. `locked` ignores the change, as a server that refuses it might. */
function reporting(mode: string, fsync: string, standbys: string, locked = false) {
  const state = { mode };
  const query = async ({ text }: { text: string }) => {
    const wanted = /set_config\('synchronous_commit', '(\w+)', false\)/.exec(text)?.[1];
    if (wanted && !locked) state.mode = wanted;
    return { rows: [wanted ? { mode: state.mode } : { mode: state.mode, fsync, standbys }] };
  };
  return { state, client: { query } as unknown as pg.ClientBase };
}

describe("a database that can't store commits on its own disk", () => {
  it("is refused with fsync off and no standbys", async () => {
    const { client } = reporting("on", "off", "");
    await expect(requireStoredCommits(client)).rejects.toThrow(/fsync/);
  });

  // Neon turns fsync off because a commit waits for its log keepers instead. off and local skip that wait.
  it("is accepted on Neon, where off becomes on", async () => {
    const { client, state } = reporting("off", "off", "walproposer");
    await requireStoredCommits(client);
    expect(state.mode).toBe("on");
  });

  it("is refused when it still reports off", async () => {
    const { client } = reporting("off", "on", "", true);
    await expect(requireStoredCommits(client)).rejects.toThrow(/synchronous_commit/);
  });
});

describe("an account pool's connection hook", () => {
  /** The guard wraps each connection's query, so every call gets a new one. */
  function connection(server: { fsync: string; bound?: boolean }): pg.ClientBase {
    const query = async ({ text }: { text: string }) => {
      if (text.includes("dohc_recovery_binding")) return { rows: server.bound ? [{}] : [] };
      return { rows: [{ mode: "on", fsync: server.fsync, standbys: "" }] };
    };
    return { on: () => undefined, query } as unknown as pg.ClientBase;
  }

  it("refuses each unsafe connection, says why once, and accepts a repaired database", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fatal = vi.fn((text: string): never => {
      throw new Error(text);
    });
    try {
      const onConnect = accountStoreGuard(undefined, fatal);
      await expect(onConnect(connection({ fsync: "off" }))).rejects.toThrow(/fsync/);
      await expect(onConnect(connection({ fsync: "off" }))).rejects.toThrow(/fsync/);
      expect(said.mock.calls).toEqual([[expect.stringContaining("fsync")]]);
      await onConnect(connection({ fsync: "on" }));
      await expect(onConnect(connection({ fsync: "off" }))).rejects.toThrow(/fsync/);
      expect(said).toHaveBeenCalledTimes(2);
      expect(fatal).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
    }
  });

  it("stops the service for the wrong database, even an unsafe one", async () => {
    const fatal = vi.fn((text: string): never => {
      throw new Error(text);
    });
    const onConnect = accountStoreGuard(undefined, fatal);
    await expect(onConnect(connection({ fsync: "off", bound: true }))).rejects.toThrow(
      /does not match/,
    );
    expect(fatal).toHaveBeenCalledOnce();
  });
});
