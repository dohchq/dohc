import type { Pool, PoolClient, PoolConfig } from "pg";

/** How workspace-api keeps its connections to the account database. */
export const ACCOUNT_POOL = {
  connectionTimeoutMillis: 3000,
  // Longer than the 30 s health check interval in docker-compose.self-host.yml. Otherwise an idle server
  // closes its connection between checks, and every check opens and verifies a new one.
  idleTimeoutMillis: 60_000,
  // An idle connection that the network dropped leaves the pool after about 11 s: 1 s, then ten probes 1 s apart.
  // After a drop, each request may wait 5 s for one of them, so the sooner they go, the fewer requests wait.
  keepAlive: true,
  keepAliveInitialDelayMillis: 1_000,
  query_timeout: 5000,
  statement_timeout: 5000,
} satisfies PoolConfig;

/**
 * Closes a connection released while its statement is still running. That statement timed out, and Kysely
 * releases the connection without an error, so the pool would hand it out again.
 */
export function closeTimedOutConnections(pool: Pool): void {
  pool.on("release", (_error, client) => {
    // `_activeQuery` is private in `pg`. accountPool.test.ts fails if it is renamed.
    if ((client as PoolClient & { _activeQuery?: unknown })._activeQuery) void client.end();
  });
}
