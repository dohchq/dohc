import pg from "pg";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The shared migration runner used by `pnpm migrate`, the dev-data reset, and
// the self-host compose init container. A fresh Postgres must gain the Better
// Auth schema that the auth service and relay query.
import {
  applyMigrations,
  DEV_POSTGRES_URL,
  listMigrations,
} from "../../../../scripts/lib/apply-migrations.mjs";

const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const RETIRED_TABLES = [
  "agent_approvals",
  "agent_runs",
  "app_trust_grants",
  "app_packages",
  "database_operations",
  "database_files",
  "assets",
  "document_states",
  "atom_revisions",
  "atoms",
  "locks",
  "shares",
  "permissions",
  "folders",
  "workspace_events",
  "workspace_members",
  "workspaces",
  "users",
] as const;

// Runs against the live dev Postgres (same requirement as the workspace-auth
// betterAuth conformance test: `pnpm dev:postgres` first). When no Postgres is
// reachable the whole suite skips rather than failing, so unit CI without a
// database stays green. DOHC_REQUIRE_POSTGRES turns that skip into a failure.
// A refused connection fails at once; the timeout covers only a slow answer,
// and under the full JS gate a 2 s bound timed out against a healthy database.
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

describe.skipIf(!pgAvailable)("applyMigrations bootstraps the full Postgres schema", () => {
  let client: pg.Client;
  // An isolated schema keeps the assertions non-destructive: the migration SQL
  // is unqualified, so with search_path pointed at a throwaway schema every
  // `create table if not exists` lands there and is dropped on teardown —
  // the shared dev `public` schema is never touched.
  const schema = `mig_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: POSTGRES_URL });
    await client.connect();
    await client.query(`create schema "${schema}"`);
    await client.query(`set search_path to "${schema}"`);
  });

  afterAll(async () => {
    if (client) {
      await client.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  });

  it("applies every migration in order, including the Better Auth schema", async () => {
    const migrations = await listMigrations();
    expect(migrations.map((m) => m.id)).toContain("0001_better_auth");

    const ran = await applyMigrations(client);
    expect(ran).toEqual(migrations.map((m) => m.id));

    const tables = await client.query<{
      user_tbl: string | null;
      session_tbl: string | null;
      device_tbl: string | null;
      workspaces_tbl: string | null;
      crash_reports_tbl: string | null;
      app_users_tbl: string | null;
    }>(
      `select
         to_regclass('"${schema}"."user"') as user_tbl,
         to_regclass('"${schema}"."session"') as session_tbl,
         to_regclass('"${schema}"."deviceCode"') as device_tbl,
         to_regclass('"${schema}".workspaces') as workspaces_tbl,
         to_regclass('"${schema}".crash_reports') as crash_reports_tbl,
         to_regclass('"${schema}".app_auth_users') as app_users_tbl`,
    );
    const row = tables.rows[0];
    expect(row.user_tbl).not.toBeNull();
    expect(row.session_tbl).not.toBeNull();
    expect(row.device_tbl).not.toBeNull();
    expect(row.workspaces_tbl).toBeNull();
    expect(row.crash_reports_tbl).not.toBeNull();
    expect(row.app_users_tbl).not.toBeNull();

    const ledger = await client.query<{ id: string }>(
      `select id from "${schema}".dohc_migrations order by id`,
    );
    expect(ledger.rows.map((r) => r.id)).toEqual(migrations.map((m) => m.id));

    const indexes = await client.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes where schemaname = $1 order by indexname`,
      [schema],
    );
    const byName = new Map(indexes.rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get("user_verified_lower_email_idx")).toContain("lower(email)");
    expect(byName.get("user_verified_lower_email_idx")).toContain('"emailVerified" = true');
    expect(byName.get("app_auth_users_scope_id")).toContain("(workspace_id, app_scope_id, id)");
    expect(byName.get("app_auth_codes_workspace_id")).toContain("(workspace_id)");
    expect(byName.get("deviceCode_userId_idx")).toContain('"userId"');
    expect(byName.get("deviceCode_userId_idx")).toContain('"userId" IS NOT NULL');
  });

  it("is idempotent: a second run applies nothing", async () => {
    const ranAgain = await applyMigrations(client);
    expect(ranAgain).toEqual([]);
  });

  it("upgrades an earlier schema without deleting Better Auth data", async () => {
    const upgradeSchema = `${schema}_upgrade`;
    const upgradeClient = new pg.Client({ connectionString: POSTGRES_URL });
    await upgradeClient.connect();
    try {
      await upgradeClient.query(`create schema "${upgradeSchema}"`);
      await upgradeClient.query(`set search_path to "${upgradeSchema}"`);

      const migrations = await listMigrations();
      const authMigration = migrations.find((migration) => migration.id === "0001_better_auth");
      expect(authMigration).toBeDefined();
      await upgradeClient.query(await readFile(authMigration!.path, "utf8"));
      await upgradeClient.query(
        `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         values ('kept-user', 'Kept User', 'kept@example.test', true, now(), now())`,
      );
      // A sign-in and a pending device code from before sessions recorded their kind.
      await upgradeClient.query(
        `insert into "session" ("id", "expiresAt", "token", "updatedAt", "userId")
         values ('untyped-session', now() + interval '1 day', 'untyped-token', now(), 'kept-user')`,
      );
      await upgradeClient.query(
        `insert into "deviceCode" ("id", "deviceCode", "userCode", "expiresAt", "status")
         values ('untyped-code', 'untyped-code', 'UNTYPED', now() + interval '10 minutes', 'pending')`,
      );

      for (const table of RETIRED_TABLES) {
        await upgradeClient.query(`create table "${table}" (id text primary key)`);
        await upgradeClient.query(`insert into "${table}" (id) values ('retired-row')`);
      }
      await upgradeClient.query(`
        create table dohc_migrations (
          id text primary key,
          applied_at timestamptz not null default now()
        )
      `);
      await upgradeClient.query(
        `insert into dohc_migrations (id)
         values ('0001_initial'), ('0002_better_auth'), ('0003_partial_path_unique')`,
      );

      const ran = await applyMigrations(upgradeClient);
      expect(ran).toEqual([
        "0001_better_auth",
        "0002_remove_retired_workspace_schema",
        "0003_crash_reports",
        "0004_account_deletion",
        "0005_credential_fences",
        "0006_session_created_on_database_clock",
        "0007_session_client_kind",
        "0008_app_sign_in",
        "0009_performance_indexes",
      ]);

      for (const table of RETIRED_TABLES) {
        const result = await upgradeClient.query<{ table_name: string | null }>(
          "select to_regclass($1) as table_name",
          [`"${upgradeSchema}"."${table}"`],
        );
        expect(result.rows[0].table_name).toBeNull();
      }
      const keptUser = await upgradeClient.query<{ email: string }>(
        `select "email" from "user" where "id" = 'kept-user'`,
      );
      expect(keptUser.rows).toEqual([{ email: "kept@example.test" }]);
      // Every account signs in again, and a session without a known kind can't be created.
      const left = await upgradeClient.query<{ sessions: number; codes: number }>(
        `select (select count(*) from "session")::int as sessions,
                (select count(*) from "deviceCode")::int as codes`,
      );
      expect(left.rows).toEqual([{ sessions: 0, codes: 0 }]);
      const insertSession = (kind: string | null) =>
        upgradeClient.query(
          `insert into "session" ("id", "expiresAt", "token", "updatedAt", "userId", "clientKind")
           values ($1, now() + interval '1 day', $1, now(), 'kept-user', $2)`,
          [`session-${kind}`, kind],
        );
      await expect(insertSession(null)).rejects.toMatchObject({ code: "23502" });
      await expect(insertSession("agent")).rejects.toMatchObject({ code: "23514" });
      await insertSession("phone");
    } finally {
      await upgradeClient
        .query(`drop schema if exists "${upgradeSchema}" cascade`)
        .catch(() => undefined);
      await upgradeClient.end().catch(() => undefined);
    }
  });
});
