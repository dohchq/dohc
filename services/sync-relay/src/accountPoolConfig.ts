import type { PoolConfig } from "pg";

/** How the relay keeps its connections to the account database. */
export const ACCOUNT_POOL = {
  // A new connection costs a handshake, a sign-in and the account store checks before its first query, and
  // people often pause longer than pg's default of 10 seconds.
  idleTimeoutMillis: 60_000,
  // The network can drop a connection without telling either end. A query sent on one fails after this long,
  // and replaceUnanswered keeps the connection from being used again.
  query_timeout: 5_000,
} satisfies PoolConfig;
