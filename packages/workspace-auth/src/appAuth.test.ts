import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_POOL } from "./accountPool";
import {
  AppSignInInputError,
  createAppAuth,
  purgeAppSignInWorkspaces,
  SWEEP_BATCH_ROWS,
  sweepAppSignIns,
  type AppAuth,
  type AppSignedIn,
} from "./appAuth";
import { DEV_POSTGRES_URL } from "./devPostgres";
import type { EmailMessage } from "./smtp";

// Runs against the dev Postgres in a throwaway schema, as credentialFence.test.ts
// does. Without a reachable Postgres the suite skips, unless
// DOHC_REQUIRE_POSTGRES=1 makes that a failure.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const MIGRATIONS = new URL("../../workspace-postgres/src/db/migrations/", import.meta.url);
const probe = new pg.Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: 30_000 });
let pgAvailable = false;
try {
  await probe.connect();
  await probe.end();
  pgAvailable = true;
} catch (error) {
  if (process.env.DOHC_REQUIRE_POSTGRES === "1") {
    throw new Error(`DOHC_REQUIRE_POSTGRES=1 but no Postgres is reachable at ${POSTGRES_URL}.`, {
      cause: error,
    });
  }
}

const SECRET = "app-auth-test-secret-0123456789abcdef";
const WORKSPACE = "ws-a";
const APP = "app-a";
const OWNER = "owner-a";
const IP = "203.0.113.7";
const WRONG_CODE = {
  ok: false,
  code: "APP_SIGN_IN_CODE_WRONG",
  message: "That code is wrong or has expired. Ask for a new code.",
};

describe.skipIf(!pgAvailable)("app sign-in codes", () => {
  const schema = `app_auth_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let pool: pg.Pool;
  let auth: AppAuth;
  const sent: EmailMessage[] = [];
  let failSends = false;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: POSTGRES_URL, options: `-c search_path=${schema}` });
    await pool.query(`create schema "${schema}"`);
    const files = (await readdir(MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    for (const file of files) await pool.query(await readFile(new URL(file, MIGRATIONS), "utf8"));
    auth = createAppAuth({
      pool,
      secret: SECRET,
      siteOrigin: "https://share.example.test",
      sendEmail: async (message) => {
        if (failSends) throw new Error("The mail server refused the message.");
        sent.push(message);
      },
    });
  });

  beforeEach(async () => {
    sent.length = 0;
    failSends = false;
    await pool.query(
      "truncate app_auth_users, app_auth_sessions, app_auth_codes, app_auth_limits cascade",
    );
  });

  afterAll(async () => {
    await pool?.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined);
    await pool?.end().catch(() => undefined);
  });

  type Send = Partial<Parameters<AppAuth["sendCode"]>[0]> & { email: string };
  type Verify = Partial<Parameters<AppAuth["verifyCode"]>[0]> & { email: string; code: string };
  const send = (input: Send) =>
    auth.sendCode({
      workspaceId: WORKSPACE,
      appScopeId: APP,
      ownerUserId: OWNER,
      clientAddress: IP,
      ...input,
    });
  const verify = (input: Verify) =>
    auth.verifyCode({ workspaceId: WORKSPACE, appScopeId: APP, clientAddress: IP, ...input });

  // Moves every counted request this many minutes into the past.
  const age = (minutes: number) =>
    pool.query(
      `update app_auth_limits set
         hits = array(select hit - make_interval(mins => $1) from unnest(hits) as hit),
         expires_at = expires_at - make_interval(mins => $1)`,
      [minutes],
    );

  function lastCode(to: string): string {
    const message = [...sent].reverse().find((entry) => entry.to === to);
    const code = message && /^\d{6}$/m.exec(message.text)?.[0];
    if (!code) throw new Error(`no code was sent to ${to}`);
    return code;
  }

  async function signIn(
    email: string,
    scope = { workspaceId: WORKSPACE, appScopeId: APP },
  ): Promise<AppSignedIn> {
    expect(await send({ ...scope, email })).toEqual({ ok: true });
    const result = await verify({ ...scope, email, code: lastCode(email.trim().toLowerCase()) });
    if (!result.ok) throw new Error(result.message);
    return result;
  }

  it("emails a fixed message and signs in with its code", async () => {
    const signedIn = await signIn("  Alice@Example.TEST ");
    expect(signedIn.email).toBe("alice@example.test");
    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message!.to).toBe("alice@example.test");
    expect(message!.subject).toBe("Your dohc sign-in code");
    expect(message!.fromName).toBeUndefined();
    expect(message!.text).toContain(
      "on the dohc sign-in page at share.example.test to sign in to an app.",
    );
    expect(message!.text).toContain("An app never asks you for it.");
    expect(message!.text).toContain("5 minutes");
    for (const text of [message!.text, message!.html, message!.subject]) {
      expect(text).not.toContain(APP);
      expect(text).not.toContain(WORKSPACE);
    }
    expect(signedIn.expiresAtMs).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    await expect(
      auth.resolveSession({
        workspaceId: WORKSPACE,
        appScopeId: APP,
        token: signedIn.sessionToken,
      }),
    ).resolves.toEqual({ appUserId: signedIn.appUserId, email: "alice@example.test" });
    const stored = await pool.query("select token_hash from app_auth_sessions");
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].token_hash).not.toContain(signedIn.sessionToken);
  });

  it("issues a session directly for a verified email with the same appUserId as email code sign-in", async () => {
    const viaCode = await signIn("  Alice@Example.TEST ");
    const viaAccount = await auth.issueSessionForEmail({
      workspaceId: WORKSPACE,
      appScopeId: APP,
      email: "alice@example.test",
      clientAddress: IP,
    });
    expect(viaAccount.ok).toBe(true);
    if (!viaAccount.ok) throw new Error(viaAccount.message);
    expect(viaAccount.appUserId).toBe(viaCode.appUserId);
    expect(viaAccount.email).toBe("alice@example.test");
    expect(viaAccount.sessionToken).not.toBe(viaCode.sessionToken);
    await expect(
      auth.resolveSession({
        workspaceId: WORKSPACE,
        appScopeId: APP,
        token: viaAccount.sessionToken,
      }),
    ).resolves.toEqual({ appUserId: viaCode.appUserId, email: "alice@example.test" });
  });

  it("signs out a session only within its app", async () => {
    const signedIn = await signIn("di@example.test");
    const token = signedIn.sessionToken;
    const session = { workspaceId: WORKSPACE, appScopeId: APP, token };
    await auth.signOut({ ...session, appScopeId: "app-b" });
    await auth.signOut({ ...session, workspaceId: "ws-b" });
    await expect(auth.resolveSession(session)).resolves.not.toBeNull();
    await auth.signOut(session);
    await expect(auth.resolveSession(session)).resolves.toBeNull();
  });

  it("keeps the same address in two apps and two workspaces as unrelated app users", async () => {
    const inA = await signIn("alice@example.test");
    const inB = await signIn("alice@example.test", { workspaceId: WORKSPACE, appScopeId: "app-b" });
    const elsewhere = await signIn("alice@example.test", { workspaceId: "ws-b", appScopeId: APP });
    expect(new Set([inA.appUserId, inB.appUserId, elsewhere.appUserId]).size).toBe(3);
    for (const [workspaceId, appScopeId] of [
      [WORKSPACE, "app-b"],
      ["ws-b", APP],
    ] as const) {
      await expect(
        auth.resolveSession({ workspaceId, appScopeId, token: inA.sessionToken }),
      ).resolves.toBeNull();
    }
    const again = await signIn("alice@example.test");
    expect(again.appUserId).toBe(inA.appUserId);
  });

  it("lists an app's people a page at a time, and removes one only within its app", async () => {
    const scope = { workspaceId: WORKSPACE, appScopeId: APP };
    const people = [];
    for (const email of ["ann@example.test", "ben@example.test", "cat@example.test"])
      people.push(await signIn(email));
    const inB = await signIn("ann@example.test", { workspaceId: WORKSPACE, appScopeId: "app-b" });
    const first = await auth.listUsers({ ...scope, limit: 2 });
    expect(first.nextAppUserId).toBe(first.users[1]!.appUserId);
    const rest = await auth.listUsers({ ...scope, limit: 2, afterAppUserId: first.nextAppUserId });
    expect(rest.nextAppUserId).toBeUndefined();
    const listed = [...first.users, ...rest.users];
    expect(listed.map((user) => user.appUserId).sort()).toEqual(
      people.map((person) => person.appUserId).sort(),
    );
    expect(listed.map((user) => user.email).sort()).toEqual([
      "ann@example.test",
      "ben@example.test",
      "cat@example.test",
    ]);
    for (const user of listed) expect(Math.abs(user.createdAtMs - Date.now())).toBeLessThan(60_000);

    const ann = people[0]!;
    const remove = (appScopeId: string) =>
      auth.removeUser({ ...scope, appScopeId, appUserId: ann.appUserId });
    expect(await remove("app-b")).toBe(false);
    expect(await remove(APP)).toBe(true);
    expect(await remove(APP)).toBe(false);
    await expect(auth.resolveSession({ ...scope, token: ann.sessionToken })).resolves.toBeNull();
    await expect(
      auth.resolveSession({ ...scope, appScopeId: "app-b", token: inB.sessionToken }),
    ).resolves.not.toBeNull();
    expect((await auth.listUsers({ ...scope, limit: 100 })).users).toHaveLength(2);
    // The address signs in again as a new person, who can't reach the removed one's records.
    expect((await signIn("ann@example.test")).appUserId).not.toBe(ann.appUserId);
  });

  it("accepts a code once, and only within its app", async () => {
    await send({ email: "bo@example.test" });
    const code = lastCode("bo@example.test");
    expect(await verify({ appScopeId: "app-b", email: "bo@example.test", code })).toEqual(
      WRONG_CODE,
    );
    const once = () => verify({ email: "bo@example.test", code });
    const results = await Promise.all([once(), once(), once()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await once()).toEqual(WRONG_CODE);
  });

  it("gives every failure the same answer and ends a code after five tries", async () => {
    const unknown = await verify({ email: "nobody@example.test", code: "123456" });
    await send({ email: "cy@example.test" });
    const code = lastCode("cy@example.test");
    const wrong = code === "000000" ? "000001" : "000000";
    const misses = [];
    for (let i = 0; i < 5; i++)
      misses.push(await verify({ email: "cy@example.test", code: wrong }));
    const malformed = await verify({ email: "cy@example.test", code: "12ab56" });
    const burned = await verify({ email: "cy@example.test", code });
    for (const answer of [unknown, ...misses, malformed, burned])
      expect(answer).toEqual(WRONG_CODE);
  });

  it("refuses an expired code, and a replaced one", async () => {
    await send({ email: "di@example.test" });
    const first = lastCode("di@example.test");
    await pool.query("update app_auth_codes set expires_at = now() - interval '1 second'");
    expect(await verify({ email: "di@example.test", code: first })).toEqual(WRONG_CODE);
    await send({ email: "di@example.test" });
    const second = lastCode("di@example.test");
    await send({ email: "di@example.test" });
    const third = lastCode("di@example.test");
    if (second !== third)
      expect(await verify({ email: "di@example.test", code: second })).toEqual(WRONG_CODE);
    expect(await verify({ email: "di@example.test", code: third })).toMatchObject({ ok: true });
  });

  it("ends an expired session", async () => {
    const signedIn = await signIn("ed@example.test");
    await pool.query("update app_auth_sessions set expires_at = now() - interval '1 second'");
    await expect(
      auth.resolveSession({
        workspaceId: WORKSPACE,
        appScopeId: APP,
        token: signedIn.sessionToken,
      }),
    ).resolves.toBeNull();
    await expect(
      auth.resolveSession({ workspaceId: WORKSPACE, appScopeId: APP, token: "x".repeat(500) }),
    ).resolves.toBeNull();
  });

  it("sends one app's address at most five codes in 15 minutes and 20 a day", async () => {
    const networks = (i: number) => `198.51.100.${i}`;
    for (let i = 0; i < 5; i++)
      expect(await send({ email: "flood@example.test", clientAddress: networks(i) })).toEqual({
        ok: true,
      });
    const refused = await send({ email: "flood@example.test", clientAddress: networks(9) });
    expect(refused).toMatchObject({
      ok: false,
      code: "APP_SIGN_IN_LIMITED",
      limit: 5,
      windowMinutes: 15,
      used: 5,
    });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
    expect(refused.message).toMatch(
      /^This address already asked this app for 5 sign-in codes in the last 15 minutes, the most dohc allows\. Try again in \d+ minutes?\.$/,
    );
    expect(sent).toHaveLength(5);
    expect(await send({ appScopeId: "app-b", email: "flood@example.test" })).toEqual({ ok: true });

    for (let window = 1; window < 4; window++) {
      await age(16);
      for (let i = 0; i < 5; i++)
        expect(
          await send({ email: "flood@example.test", clientAddress: networks(10 * window + i) }),
        ).toEqual({ ok: true });
    }
    await age(16);
    const daily = await send({ email: "flood@example.test", clientAddress: networks(99) });
    expect(daily).toMatchObject({ limit: 20, windowMinutes: 24 * 60, used: 20 });
    if (daily.ok) throw new Error("expected a refusal");
    expect(daily.message).toMatch(
      /^This address already asked this app for 20 sign-in codes in the last 24 hours, the most dohc allows\. Try again in \d+ hours\.$/,
    );
  });

  it("sends one inbox at most 30 codes an hour from every app, ignoring +tags", async () => {
    for (let i = 0; i < 30; i++)
      expect(
        await send({
          appScopeId: `app-${i}`,
          email: `inbox+${i}@example.test`,
          clientAddress: `192.0.2.${Math.floor(i / 10)}`,
        }),
      ).toEqual({ ok: true });
    expect(
      await send({
        appScopeId: "app-new",
        email: "inbox@example.test",
        clientAddress: "192.0.2.9",
      }),
    ).toMatchObject({ limit: 30, windowMinutes: 60, used: 30 });
  });

  it("counts a whole IPv6 /64 as one network", async () => {
    const from = (n: number, clientAddress: string) =>
      send({ email: `v6-${n}@example.test`, clientAddress });
    for (let i = 0; i < 20; i++)
      expect(await from(i, `2001:db8:0:1:${(i + 1).toString(16)}::1`)).toEqual({ ok: true });
    const refused = await from(20, "2001:db8::1:ffff:0:0:2");
    expect(refused).toMatchObject({ code: "APP_SIGN_IN_LIMITED", limit: 20, windowMinutes: 60 });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.message).toMatch(/^This network already asked for 20 sign-in codes/);
    expect(await from(21, "2001:db8:0:2::1")).toEqual({ ok: true });
    expect(await from(22, "::ffff:192.0.2.1")).toEqual({ ok: true });
  });

  it("sends at most 200 codes an hour for one owner's apps, in every workspace", async () => {
    const answers = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        send({
          workspaceId: `ws-${i % 7}`,
          appScopeId: `app-${i}`,
          email: `w${i}@example.test`,
          clientAddress: `192.0.2.${Math.floor(i / 20)}`,
        }),
      ),
    );
    expect(answers.filter((answer) => !answer.ok)).toEqual([]);
    const refused = await send({
      workspaceId: "ws-new",
      email: "w200@example.test",
      clientAddress: "192.0.2.200",
    });
    expect(refused).toMatchObject({ ok: false, limit: 200, windowMinutes: 60, used: 200 });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.message).toMatch(/^Apps from this app's owner already sent 200 sign-in codes/);
    expect(
      await send({
        workspaceId: "ws-other",
        ownerUserId: "owner-b",
        email: "w200@example.test",
        clientAddress: "192.0.2.200",
      }),
    ).toEqual({ ok: true });
  });

  it("checks at most 50 codes from one network in 15 minutes", async () => {
    for (let i = 0; i < 50; i++)
      expect(await verify({ email: `g${i}@example.test`, code: "000000" })).toEqual(WRONG_CODE);
    const refused = await verify({ email: "g50@example.test", code: "000000" });
    expect(refused).toMatchObject({ code: "APP_SIGN_IN_LIMITED", limit: 50, used: 50 });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.message).toMatch(/^This network already checked 50 sign-in codes/);
    expect(
      await verify({ email: "g50@example.test", code: "000000", clientAddress: "198.51.100.1" }),
    ).toEqual(WRONG_CODE);
  });

  it("stores no address it hasn't signed in, and no network address", async () => {
    await signIn("private@example.test");
    await send({ email: "pending@example.test" });
    const rows = await pool.query(
      `select row_to_json(l)::text as row from app_auth_limits l
       union all select row_to_json(c)::text from app_auth_codes c`,
    );
    expect(rows.rows.length).toBeGreaterThan(5);
    for (const { row } of rows.rows as { row: string }[]) {
      expect(row).not.toContain("private");
      expect(row).not.toContain("pending");
      expect(row).not.toContain(IP);
      expect(row).not.toContain(OWNER);
    }
  });

  it("refuses an address that could carry a second recipient, and a missing id", async () => {
    for (const email of [
      "a@example.test, b@example.test",
      "Alice <a@example.test>",
      "a@example",
      '"a b"@example.test',
      "a@example.test\r\nbcc: b@example.test",
      `${"a".repeat(250)}@example.test`,
    ]) {
      await expect(send({ email }), email).rejects.toBeInstanceOf(AppSignInInputError);
    }
    for (const missing of [
      { clientAddress: "" },
      { clientAddress: "fe80::1%eth0" },
      { workspaceId: "" },
      { ownerUserId: "" },
    ]) {
      await expect(send({ email: "a@example.test", ...missing })).rejects.toBeInstanceOf(
        AppSignInInputError,
      );
    }
    expect(sent).toHaveLength(0);
    expect(() =>
      createAppAuth({
        pool,
        secret: SECRET,
        siteOrigin: "https://share.example.test/evil",
        sendEmail: async () => undefined,
      }),
    ).toThrow("bare origin");
  });

  it("deletes a deleted owner's workspaces' app users, sessions, and codes", async () => {
    const gone = await signIn("gone@example.test");
    const kept = await signIn("kept@example.test", { workspaceId: "ws-kept", appScopeId: APP });
    await send({ email: "pending@example.test" });
    await purgeAppSignInWorkspaces(pool, [WORKSPACE, WORKSPACE, "ws-unknown"]);
    await expect(
      auth.resolveSession({ workspaceId: WORKSPACE, appScopeId: APP, token: gone.sessionToken }),
    ).resolves.toBeNull();
    await expect(
      auth.resolveSession({ workspaceId: "ws-kept", appScopeId: APP, token: kept.sessionToken }),
    ).resolves.toEqual({ appUserId: kept.appUserId, email: "kept@example.test" });
    const left = await pool.query<{ users: number; sessions: number; codes: number }>(
      `select (select count(*) from app_auth_users)::int as users,
              (select count(*) from app_auth_sessions)::int as sessions,
              (select count(*) from app_auth_codes)::int as codes`,
    );
    expect(left.rows).toEqual([{ users: 1, sessions: 1, codes: 0 }]);
  });

  it("sweeps expired sessions, expired codes, and ended limit windows", async () => {
    await signIn("old@example.test");
    const current = await signIn("current@example.test");
    await send({ email: "late@example.test" });
    await pool.query(
      `update app_auth_sessions set expires_at = now() - interval '1 second'
       where user_id = (select id from app_auth_users where email = 'old@example.test')`,
    );
    await pool.query("update app_auth_codes set expires_at = now() - interval '1 second'");
    const { rowCount: ended } = await pool.query(
      "update app_auth_limits set expires_at = now() - interval '1 second' where cardinality(hits) = 1",
    );
    const { rows: total } = await pool.query<{ n: number }>(
      "select count(*)::int as n from app_auth_limits",
    );
    await sweepAppSignIns(pool);
    const left = await pool.query<{ sessions: number; codes: number; limits: number }>(
      `select (select count(*) from app_auth_sessions)::int as sessions,
              (select count(*) from app_auth_codes)::int as codes,
              (select count(*) from app_auth_limits)::int as limits`,
    );
    expect(ended).toBeGreaterThan(0);
    expect(left.rows).toEqual([{ sessions: 1, codes: 0, limits: total[0]!.n - ended! }]);
    await expect(
      auth.resolveSession({ workspaceId: WORKSPACE, appScopeId: APP, token: current.sessionToken }),
    ).resolves.not.toBeNull();
  });

  it("sweeps more expired rows than one batch, and leaves the rest", async () => {
    const { appUserId } = await signIn("busy@example.test");
    await pool.query("truncate app_auth_sessions, app_auth_codes, app_auth_limits");
    const expired = SWEEP_BATCH_ROWS + 1;
    const expires = "case when n <= $1 then now() else now() + interval '1 day' end";
    const rows = "from generate_series(1, $1::int + 3) n";
    await pool.query(
      `insert into app_auth_sessions (token_hash, user_id, expires_at) select n, $2, ${expires} ${rows}`,
      [expired, appUserId],
    );
    await pool.query(
      `insert into app_auth_codes (code_key, workspace_id, code_hash, expires_at)
       select n, $2, '', ${expires} ${rows}`,
      [expired, WORKSPACE],
    );
    await pool.query(
      `insert into app_auth_limits (bucket, hits, expires_at) select n, '{}', ${expires} ${rows}`,
      [expired],
    );
    const query = vi.spyOn(pool, "query");
    await sweepAppSignIns(pool);
    // Each batch is a statement of its own, so a sweep that stops early keeps what it did.
    expect(
      await Promise.all(query.mock.results.map(async ({ value }) => (await value).rowCount)),
    ).toEqual([SWEEP_BATCH_ROWS, 1, SWEEP_BATCH_ROWS, 1, SWEEP_BATCH_ROWS, 1]);
    query.mockRestore();
    const left = await pool.query(
      `select (select count(*) from app_auth_sessions where expires_at > now())::int as sessions,
              (select count(*) from app_auth_codes where expires_at > now())::int as codes,
              (select count(*) from app_auth_limits where expires_at > now())::int as limits`,
    );
    expect(left.rows).toEqual([{ sessions: 3, codes: 3, limits: 3 }]);
  });

  it("purges for longer than the pool lets a statement run", async () => {
    await send({ email: "pending@example.test" });
    const limited = new pg.Pool({
      connectionString: POSTGRES_URL,
      options: `-c search_path=${schema}`,
      ...ACCOUNT_POOL,
      query_timeout: 500,
      statement_timeout: 500,
    });
    const holder = await pool.connect();
    await holder.query("begin");
    await holder.query("select from app_auth_codes for update");
    const purge = expect(purgeAppSignInWorkspaces(limited, [WORKSPACE])).resolves.toBeUndefined();
    await expect(limited.query("select pg_sleep(5)")).rejects.toThrow("timeout");
    await expect(limited.query("select pg_sleep(5)")).rejects.toThrow("timeout");
    await holder.query("commit");
    holder.release();
    await purge;
    expect((await pool.query("select from app_auth_codes")).rowCount).toBe(0);
    await limited.end();
  });
});
