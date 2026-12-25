import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { createPostgresCrashReportStore } from "./crashReports";

// Runs against the development Postgres (`pnpm dev:postgres`) in a throwaway
// schema, and skips when no Postgres answers, like applyMigrations.test.ts.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const MIGRATION = new URL(
  "../../../packages/workspace-postgres/src/db/migrations/0003_crash_reports.sql",
  import.meta.url,
);

async function postgresReachable(): Promise<boolean> {
  const probe = new pg.Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.end();
    return true;
  } catch (error) {
    if (process.env.DOHC_REQUIRE_POSTGRES === "1") throw error;
    return false;
  }
}

describe.skipIf(!(await postgresReachable()))("crash report store", () => {
  const schema = `crash_reports_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let client: pg.Client;
  let pool: pg.Pool;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: POSTGRES_URL });
    await client.connect();
    await client.query(`create schema "${schema}"`);
    await client.query(`set search_path to "${schema}"`);
    await client.query(await readFile(MIGRATION, "utf8"));
    pool = new pg.Pool({
      connectionString: POSTGRES_URL,
      options: `-c search_path=${schema}`,
      max: 8,
    });
  });

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await client?.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined);
    await client?.end().catch(() => undefined);
  });

  beforeEach(async () => {
    await client.query("delete from crash_reports");
  });

  it("never stores past the cap, however many inserts run at once", async () => {
    const store = createPostgresCrashReportStore(pool, 3);
    await store.insert({ id: "first", appVersion: null, body: "dohc crash report" });
    await store.insert({ id: "second", appVersion: null, body: "dohc crash report" });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.insert({ id: `racer-${index}`, appVersion: null, body: "dohc crash report" }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await client.query("select count(*)::int as n from crash_reports")).rows).toEqual([
      { n: 3 },
    ]);
  });
});
