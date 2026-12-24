// `pnpm migrate` — the dedicated, idempotent Postgres migration command the dev
// flow and the self-host bootstrap run. It applies every migration under
// packages/workspace-postgres/src/db/migrations so a fresh Postgres has the
// Better Auth tables the workspace-api auth
// server and the sync-relay query BEFORE either service serves an auth request.
// Migrations can remove data. Back up Postgres before an upgrade.
import pg from "pg";
import {
  checkAccountStore,
  requireStoredCommits,
} from "../packages/workspace-auth/src/accountStore.ts";
import { applyMigrations, DEV_POSTGRES_URL } from "./lib/apply-migrations.mjs";

if (process.env.DOHC_RECOVERY_NAMESPACE !== undefined && !process.env.POSTGRES_URL)
  throw new Error("Paired recovery requires the configured account store.");
const url = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await checkAccountStore(client, process.env.DOHC_RECOVERY_NAMESPACE);
  await requireStoredCommits(client);
  console.warn("[migrate] Back up Postgres before upgrading. Pending migrations can remove data.");
  const ran = await applyMigrations(client);
  if (ran.length === 0) {
    console.log("[migrate] Postgres is up to date — no migrations to apply.");
  } else {
    console.log(`[migrate] applied ${ran.length} migration(s): ${ran.join(", ")}`);
  }
} finally {
  await client.end();
}
