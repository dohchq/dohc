/**
 * How long an unused account database connection stays open. A new one costs a handshake, a sign-in and
 * the account store checks before its first query, and people often pause longer than pg's default of 10 seconds.
 */
export const ACCOUNT_POOL_IDLE_MS = 60_000;
