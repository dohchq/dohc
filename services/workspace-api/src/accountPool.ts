import type { PoolConfig } from "pg";

/** How workspace-api keeps its connections to the account database. */
export const ACCOUNT_POOL = {
  connectionTimeoutMillis: 3000,
  // Longer than the 30 s health check interval in docker-compose.self-host.yml. Otherwise an idle server
  // closes its connection between checks, and every check opens and verifies a new one.
  idleTimeoutMillis: 60_000,
  query_timeout: 5000,
  statement_timeout: 5000,
} satisfies PoolConfig;
