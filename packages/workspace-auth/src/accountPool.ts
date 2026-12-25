import type { Pool, PoolClient, PoolConfig } from "pg";

/** How workspace-api and the sync relay keep their connections to the account database. */
export const ACCOUNT_POOL = {
  // A new connection costs a handshake, a sign-in and the account store checks before its first query. People often
  // pause longer than pg's default of 10 seconds, and docker-compose.self-host.yml checks health every 30 seconds.
  idleTimeoutMillis: 60_000,
  // The network can drop a connection without telling either end. The system probes one after each quiet second, and
  // closes it once ten probes in a row, a second apart, go unanswered. So an unused one leaves after about 11 seconds.
  keepAlive: true,
  keepAliveInitialDelayMillis: 1_000,
  // Linux sends no probes on a connection whose statement is unanswered, so these limits end that wait.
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
