import pg from "pg";
import { applyMigrations, DEV_POSTGRES_URL } from "./lib/apply-migrations.mjs";

const url = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;

const client = new pg.Client({ connectionString: url });
await client.connect();

try {
  // Ensure the auth schema is present before truncating it.
  await applyMigrations(client);
  await client.query(`
    truncate table
      "account",
      "session",
      "verification",
      "member",
      "invitation",
      "organization",
      "deviceCode",
      "user",
      account_deletion_jobs,
      app_auth_users,
      app_auth_sessions,
      app_auth_codes,
      app_auth_limits
    restart identity cascade
  `);
} finally {
  await client.end();
}
