import type { PoolConfig } from "pg";

/** How the relay keeps its unused connections to the account database. */
export const ACCOUNT_POOL = {
  // A new connection costs a handshake, a sign-in and the account store checks before its first query, and
  // people often pause longer than pg's default of 10 seconds.
  idleTimeoutMillis: 60_000,
  // The network can drop a connection without telling either end. The system probes one after 10 quiet seconds,
  // and closes it once the probes go unanswered.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
} satisfies PoolConfig;
