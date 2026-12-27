import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { canonicalIpAddress, senderAddressKey } from "@dohc/service-http";
import type { Pool, PoolClient, QueryConfig } from "pg";
import { appSignInCodeEmail } from "./email";
import { normalizeEmail } from "./signUp";
import type { SendEmail } from "./smtp";

export const APP_SIGN_IN_CODE_MINUTES = 5;
export const APP_SIGN_IN_CODE_ATTEMPTS = 5;
export const APP_SESSION_DAYS = 30;

interface Limit {
  /** The refusal's opening words, before the count. */
  said: string;
  max: number;
  minutes: number;
}
// Each limit counts the requests in the window that ends now. A code allows 5
// tries and one app sends an address at most 20 codes a day, so guessing gets
// at most 100 tries a day at a one-in-a-million code. The price is that anyone
// who knows an address can use up its codes for one app for a day, or from two
// networks its codes from every app for an hour. Failed checks lock no one out.
const LIMITS = {
  sendFromNetwork: { said: "This network already asked for", max: 20, minutes: 60 },
  sendToAppAddress: { said: "This address already asked this app for", max: 5, minutes: 15 },
  sendToAppAddressDaily: {
    said: "This address already asked this app for",
    max: 20,
    minutes: 24 * 60,
  },
  sendToInbox: { said: "dohc apps already sent this address", max: 30, minutes: 60 },
  sendForOwner: { said: "Apps from this app's owner already sent", max: 200, minutes: 60 },
  verifyFromNetwork: { said: "This network already checked", max: 50, minutes: 15 },
} as const satisfies Record<string, Limit>;
type LimitName = keyof typeof LIMITS;

// RFC 5321 caps a path at 256 octets, so an address at 254. The pattern is the
// HTML form one with a required dot, so the address can't carry a second
// recipient, a display name, or a comment into the mail transport.
const EMAIL_PATTERN =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ID_PATTERN = /^[\x21-\x7e]{1,200}$/;
const CODE_PATTERN = /^\d{6}$/;
const UNDEFINED_TABLE = "42P01";

export class AppSignInInputError extends Error {}

export interface AppSignInLimited {
  ok: false;
  code: "APP_SIGN_IN_LIMITED";
  limit: number;
  windowMinutes: number;
  used: number;
  retryAfterSeconds: number;
  message: string;
}
export interface AppSignInWrongCode {
  ok: false;
  code: "APP_SIGN_IN_CODE_WRONG";
  message: string;
}
export interface AppSignedIn {
  ok: true;
  appUserId: string;
  email: string;
  sessionToken: string;
  expiresAtMs: number;
}
export interface AppUser {
  appUserId: string;
  email: string;
}

interface AppScope {
  workspaceId: string;
  appScopeId: string;
}

/** Emailed sign-in codes for people who use shared apps. They are not server accounts. */
export function createAppAuth(options: {
  pool: Pool;
  /** BETTER_AUTH_SECRET. Only keys derived from it are used. */
  secret: string;
  sendEmail: SendEmail;
  /** The share site's origin, shown in the email. */
  siteOrigin: string;
}) {
  const { pool } = options;
  const siteOrigin = new URL(options.siteOrigin).origin;
  if (siteOrigin !== options.siteOrigin)
    throw new Error(`App sign-in needs the share site's bare origin, not ${options.siteOrigin}.`);
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", options.secret, "", info, 32));
  const codeKey = derive("dohc app sign-in code v1");
  const lookupKey = derive("dohc app sign-in lookup v1");
  const codeHash = (scope: AppScope, email: string, code: string) =>
    createHmac("sha256", codeKey)
      .update(JSON.stringify([scope.workspaceId, scope.appScopeId, email, code]))
      .digest("base64url");
  // Limit buckets and code rows are found by keyed hashes, so an address that
  // never signs in, or a network address, is never stored.
  const lookup = (parts: unknown[]) =>
    createHmac("sha256", lookupKey).update(JSON.stringify(parts)).digest("base64url");
  const codeRow = (scope: AppScope, email: string) =>
    lookup(["code", scope.workspaceId, scope.appScopeId, email]);

  /** Counts one try against every limit, or none if any limit is used up. */
  async function limited(
    counts: Partial<Record<LimitName, unknown>>,
  ): Promise<AppSignInLimited | null> {
    const checks = (Object.keys(counts) as LimitName[]).map((name) => ({
      limit: LIMITS[name],
      bucket: lookup(["limit", name, counts[name]]),
    }));
    return inTransaction(pool, async (client) => {
      // Sorted, so two sends that share buckets lock them in the same order.
      // A bucket keeps the time of each request inside its window. The oldest
      // one leaving the window is when the next request fits.
      const { rows } = await client.query<{ bucket: string; hits: number; retry: number }>(
        `insert into app_auth_limits as l (bucket, hits, expires_at)
         select bucket, array[now()], now() + make_interval(mins => minutes)
         from unnest($1::text[], $2::int[]) as t (bucket, minutes)
         order by bucket
         on conflict (bucket) do update set
           hits = array(select hit from unnest(l.hits || now()) as hit
             where hit > now() - (excluded.expires_at - now()) order by hit),
           expires_at = excluded.expires_at
         returning bucket, cardinality(hits) as hits,
           ceil(extract(epoch from hits[1] + (expires_at - now()) - now()))::int as retry`,
        [checks.map((check) => check.bucket), checks.map((check) => check.limit.minutes)],
      );
      for (const { limit, bucket } of checks) {
        const row = rows.find((candidate) => candidate.bucket === bucket)!;
        if (row.hits > limit.max)
          return { keep: false, result: refusal(limit, row.hits - 1, Math.max(1, row.retry)) };
      }
      return { keep: true, result: null };
    });
  }

  async function insertUserAndSession(
    client: PoolClient,
    scope: AppScope,
    email: string,
  ): Promise<AppSignedIn> {
    const user = await client.query<{ id: string }>(
      `insert into app_auth_users (id, workspace_id, app_scope_id, email) values ($1, $2, $3, $4)
       on conflict (workspace_id, app_scope_id, email) do update set email = excluded.email
       returning id`,
      [randomUUID(), scope.workspaceId, scope.appScopeId, email],
    );
    const sessionToken = randomBytes(32).toString("base64url");
    const session = await client.query<{ expires_at_ms: string }>(
      `insert into app_auth_sessions (token_hash, user_id, expires_at)
       values ($1, $2, now() + make_interval(days => $3))
       returning floor(extract(epoch from expires_at) * 1000)::bigint as expires_at_ms`,
      [tokenHash(sessionToken), user.rows[0]!.id, APP_SESSION_DAYS],
    );
    return {
      ok: true,
      appUserId: user.rows[0]!.id,
      email,
      sessionToken,
      expiresAtMs: Number(session.rows[0]!.expires_at_ms),
    };
  }

  return {
    /** Emails a new code. The answer is the same whether or not the address signed in before. */
    async sendCode(
      input: AppScope & { ownerUserId: string; email: string; clientAddress: string },
    ) {
      const scope = checkedScope(input);
      const email = checkedEmail(input.email);
      if (!ID_PATTERN.test(input.ownerUserId))
        throw new AppSignInInputError("An app sign-in names an invalid app owner.");
      const appAddress = [scope.workspaceId, scope.appScopeId, email];
      const refused = await limited({
        sendFromNetwork: networkOf(input.clientAddress),
        sendToAppAddress: appAddress,
        sendToAppAddressDaily: appAddress,
        sendToInbox: email.replace(/\+[^@]*@/, "@"),
        sendForOwner: input.ownerUserId,
      });
      if (refused) return refused;
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      await options.sendEmail(
        appSignInCodeEmail({ to: email, code, siteOrigin, minutes: APP_SIGN_IN_CODE_MINUTES }),
      );
      // Stored once the email is sent, so a failed send leaves the last code working.
      await pool.query(
        `insert into app_auth_codes (code_key, workspace_id, code_hash, attempts, expires_at)
         values ($1, $2, $3, 0, now() + make_interval(mins => $4))
         on conflict (code_key) do update
           set code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at`,
        [
          codeRow(scope, email),
          scope.workspaceId,
          codeHash(scope, email, code),
          APP_SIGN_IN_CODE_MINUTES,
        ],
      );
      return { ok: true as const };
    },

    /** Signs in with a code. Every failure gets the same answer. */
    async verifyCode(
      input: AppScope & { email: string; code: string; clientAddress: string },
    ): Promise<AppSignedIn | AppSignInWrongCode | AppSignInLimited> {
      const scope = checkedScope(input);
      const email = checkedEmail(input.email);
      const refused = await limited({ verifyFromNetwork: networkOf(input.clientAddress) });
      if (refused) return refused;
      if (!CODE_PATTERN.test(input.code)) return WRONG_CODE;
      const key = codeRow(scope, email);
      return inTransaction<AppSignedIn | AppSignInWrongCode>(pool, async (client) => {
        const attempt = await client.query<{ code_hash: string }>(
          `update app_auth_codes set attempts = attempts + 1
           where code_key = $1 and expires_at > now() and attempts < $2
           returning code_hash`,
          [key, APP_SIGN_IN_CODE_ATTEMPTS],
        );
        const stored = attempt.rows[0]?.code_hash;
        // A wrong code is committed too, so it uses up one of the code's tries.
        if (!stored || !sameText(stored, codeHash(scope, email, input.code)))
          return { keep: true, result: WRONG_CODE };
        await client.query("delete from app_auth_codes where code_key = $1", [key]);
        return { keep: true, result: await insertUserAndSession(client, scope, email) };
      });
    },

    /**
     * Signs in directly for an already verified dohc account email. Produces the
     * exact same appUserId as verifying an emailed code for that email and share.
     */
    async issueSessionForEmail(
      input: AppScope & { email: string; clientAddress: string },
    ): Promise<AppSignedIn | AppSignInLimited> {
      const scope = checkedScope(input);
      const email = checkedEmail(input.email);
      const refused = await limited({ verifyFromNetwork: networkOf(input.clientAddress) });
      if (refused) return refused;
      return inTransaction<AppSignedIn>(pool, async (client) => ({
        keep: true,
        result: await insertUserAndSession(client, scope, email),
      }));
    },

    /** The app user a session token belongs to, only within the app it was issued for. */
    async resolveSession(input: AppScope & { token: string }): Promise<AppUser | null> {
      if (typeof input.token !== "string" || input.token.length === 0 || input.token.length > 128)
        return null;
      const scope = checkedScope(input);
      const { rows } = await pool.query<{ id: string; email: string }>(
        `select u.id, u.email from app_auth_sessions s join app_auth_users u on u.id = s.user_id
         where s.token_hash = $1 and s.expires_at > now()
           and u.workspace_id = $2 and u.app_scope_id = $3`,
        [tokenHash(input.token), scope.workspaceId, scope.appScopeId],
      );
      return rows[0] ? { appUserId: rows[0].id, email: rows[0].email } : null;
    },

    /** Ends a session, only within the app it was issued for. */
    async signOut(input: AppScope & { token: string }): Promise<void> {
      if (typeof input.token !== "string" || input.token.length === 0 || input.token.length > 128)
        return;
      const scope = checkedScope(input);
      await pool.query(
        `delete from app_auth_sessions s using app_auth_users u
         where s.token_hash = $1 and u.id = s.user_id
           and u.workspace_id = $2 and u.app_scope_id = $3`,
        [tokenHash(input.token), scope.workspaceId, scope.appScopeId],
      );
    },

    /** The people who signed in to an app scope, a page at a time in id order. */
    async listUsers(
      input: AppScope & { afterAppUserId?: string; limit: number },
    ): Promise<{ users: (AppUser & { createdAtMs: number })[]; nextAppUserId?: string }> {
      const scope = checkedScope(input);
      if (input.afterAppUserId !== undefined && !ID_PATTERN.test(input.afterAppUserId))
        throw new AppSignInInputError("An app user list names an invalid app user.");
      const { rows } = await pool.query<{ id: string; email: string; created_at_ms: string }>(
        `select id, email, floor(extract(epoch from created_at) * 1000)::bigint as created_at_ms
         from app_auth_users
         where workspace_id = $1 and app_scope_id = $2 and ($3::text is null or id > $3)
         order by id limit $4`,
        [scope.workspaceId, scope.appScopeId, input.afterAppUserId ?? null, input.limit + 1],
      );
      const users = rows.slice(0, input.limit).map((row) => ({
        appUserId: row.id,
        email: row.email,
        createdAtMs: Number(row.created_at_ms),
      }));
      return rows.length > input.limit
        ? { users, nextAppUserId: users[users.length - 1]!.appUserId }
        : { users };
    },

    /**
     * Removes a person and ends their sessions. Records keep the old id, so if they sign in
     * again they are a new person who can't reach them. Says whether the person was there.
     */
    async removeUser(input: AppScope & { appUserId: string }): Promise<boolean> {
      const scope = checkedScope(input);
      const { rowCount } = await pool.query(
        "delete from app_auth_users where id = $1 and workspace_id = $2 and app_scope_id = $3",
        [input.appUserId, scope.workspaceId, scope.appScopeId],
      );
      return rowCount === 1;
    },
  };
}

export type AppAuth = ReturnType<typeof createAppAuth>;

// Deleting 300,000 app users took 8 seconds, longer than the pool lets a statement run, and trying again would take
// as long. Without its own limit, an account whose apps have that many could never be deleted.
const PURGE_TIMEOUT_MS = 60_000;

/** Deletes every app user, session, and code of these workspaces. */
export async function purgeAppSignInWorkspaces(
  pool: Pool,
  workspaceIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(workspaceIds)];
  if (ids.length === 0) return;
  await ignoringMissingTables(() =>
    inTransaction(pool, async (client) => {
      await client.query(`set local statement_timeout = ${PURGE_TIMEOUT_MS}`);
      const purge: QueryConfig & { query_timeout: number } = {
        text: `with users as (delete from app_auth_users where workspace_id = any($1::text[]))
          delete from app_auth_codes where workspace_id = any($1::text[])`,
        values: [ids],
        query_timeout: PURGE_TIMEOUT_MS,
      };
      return { keep: true, result: await client.query(purge) };
    }),
  );
}

/** How many expired rows one statement deletes. */
export const SWEEP_BATCH_ROWS = 5_000;

/**
 * Deletes expired sessions and codes, and limits with no request left in their window. Each batch is a statement of
 * its own, so a sweep that a time limit stops keeps what it did, and the next one goes on from there.
 */
export async function sweepAppSignIns(pool: Pool): Promise<void> {
  await ignoringMissingTables(async () => {
    for (const table of ["app_auth_sessions", "app_auth_codes", "app_auth_limits"]) {
      let deleted: number | null;
      do {
        // Without the outer check, Postgres 17.5 also deletes a row that a request renews while this waits for it.
        ({ rowCount: deleted } = await pool.query(
          `delete from ${table} where expires_at <= now() and ctid = any(array(
             select ctid from ${table} where expires_at <= now() order by expires_at limit $1))`,
          [SWEEP_BATCH_ROWS],
        ));
      } while (deleted === SWEEP_BATCH_ROWS);
    }
  });
}

// A server whose operator hasn't applied migration 0008 has no app users to delete.
async function ignoringMissingTables(query: () => Promise<unknown>): Promise<void> {
  try {
    await query();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== UNDEFINED_TABLE) throw error;
  }
}

/** Runs `work` in a transaction that commits when it says to keep its writes. */
async function inTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<{ keep: boolean; result: T }>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("begin");
    const { keep, result } = await work(client);
    await client.query(keep ? "commit" : "rollback");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

const WRONG_CODE: AppSignInWrongCode = {
  ok: false,
  code: "APP_SIGN_IN_CODE_WRONG",
  message: "That code is wrong or has expired. Ask for a new code.",
};

function refusal(limit: Limit, used: number, retryAfterSeconds: number): AppSignInLimited {
  return {
    ok: false,
    code: "APP_SIGN_IN_LIMITED",
    limit: limit.max,
    windowMinutes: limit.minutes,
    used,
    retryAfterSeconds,
    message: `${limit.said} ${used} sign-in codes in the last ${duration(limit.minutes)}, the most dohc allows. Try again in ${duration(Math.ceil(retryAfterSeconds / 60))}.`,
  };
}

function duration(minutes: number): string {
  if (minutes >= 120) return `${Math.ceil(minutes / 60)} hours`;
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function checkedScope(input: AppScope): AppScope {
  if (!ID_PATTERN.test(input.workspaceId) || !ID_PATTERN.test(input.appScopeId))
    throw new AppSignInInputError("An app sign-in names an invalid workspace or app.");
  return { workspaceId: input.workspaceId, appScopeId: input.appScopeId };
}

function checkedEmail(value: string): string {
  const email = typeof value === "string" ? normalizeEmail(value) : "";
  if (email.length > 254 || !EMAIL_PATTERN.test(email))
    throw new AppSignInInputError("Enter an email address like name@example.com.");
  return email;
}

// One IPv6 subscriber usually holds a whole /64, so it counts as one network.
function networkOf(address: string): string {
  if (!canonicalIpAddress(address))
    throw new AppSignInInputError("An app sign-in needs the client's network address.");
  return senderAddressKey(address);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
