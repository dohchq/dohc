import type { PoolConfig } from "pg";

/** How the relay keeps its unused connections to the account database. */
export const ACCOUNT_POOL = {
  // A new connection costs a handshake, a sign-in and the account store checks before its first query, and
  // people often pause longer than pg's default of 10 seconds.
  idleTimeoutMillis: 60_000,
  // The network can drop a connection without telling either end. The system probes one after each quiet second, and
  // closes it once ten probes in a row, a second apart, go unanswered. Most app requests wait 15 seconds, so by the
  // time one that met a dead connection is tried again, the other dead ones are gone.
  keepAlive: true,
  keepAliveInitialDelayMillis: 1_000,
} satisfies PoolConfig;
