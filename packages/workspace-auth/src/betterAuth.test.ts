import { createHmac } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEV_POSTGRES_URL } from "./devPostgres";
import { createWorkspaceAuth, emailedLinkNextPage, type WorkspaceAuth } from "./betterAuth";
import { createPostgresCredentialFence } from "./credentialFence";
import {
  createAccountSessionResolver,
  createPhoneCapableAccountSessionResolver,
  createPostgresAccountSessions,
  createSessionActorResolver,
  UnauthorizedError,
  type ResolveActor,
} from "./session";
import { SIGN_UP_INVITE_LINK_HEADER, type SignUpAdmission } from "./signUp";
import type { EmailMessage } from "./smtp";

// Runs against the live dev Postgres (same requirement as workspace-postgres
// conformance tests): pnpm dev:postgres first. The 0001_better_auth migration
// must be applied (test setup applies it idempotently).
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;

let pool: Pool;
let auth: WorkspaceAuth;
// The transport under test is exercised in smtp.test.ts; here the sender only
// has to record what the auth surface asked to deliver.
const sent: EmailMessage[] = [];

function lastEmailTo(email: string): EmailMessage {
  const message = [...sent].reverse().find((entry) => entry.to === email);
  if (!message) throw new Error(`no email was sent to ${email}`);
  return message;
}

function linkIn(message: EmailMessage): URL {
  const match = /https?:\/\/\S+/.exec(message.text);
  if (!match) throw new Error(`no link in email: ${message.text}`);
  return new URL(match[0]);
}

// A refused connection fails at once, so a run without Postgres still skips
// immediately. The timeout covers only a slow answer: under the full JS gate a
// 2 s bound timed out against a healthy database.
const probe = new Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: 30_000 });
let pgAvailable = false;
try {
  await probe.connect();
  await probe.end();
  pgAvailable = true;
} catch (error) {
  // Self-skipping is right for local dev, and wrong anywhere this suite is the
  // thing standing between a change and the collab surface's authorization
  // behaviour. In CI a Postgres that failed to start would otherwise skip every
  // test here and report green -- a hollow pass. DOHC_REQUIRE_POSTGRES turns an
  // unreachable database into a failure instead.
  if (process.env.DOHC_REQUIRE_POSTGRES === "1") {
    throw new Error(
      `DOHC_REQUIRE_POSTGRES=1 but no Postgres is reachable at ${POSTGRES_URL}. ` +
        "These tests apply the real 0001_better_auth.sql migration and exercise " +
        "session/authorization behaviour through it; skipping them here would " +
        "report green without checking anything.",
      { cause: error },
    );
  }
}

const describeWithPostgres = describe.skipIf(!pgAvailable);

describe("the page an emailed link returns to", () => {
  const link = (callbackURL: string) =>
    `http://localhost:1786/api/auth/verify?token=t&callbackURL=${encodeURIComponent(callbackURL)}`;
  it("keeps a device sign-in, the join page, and the workspaces page, and nothing else", () => {
    expect(emailedLinkNextPage(link("/device?user_code=ABCD-EFGH"))).toBe(
      "/device?user_code=ABCD-EFGH",
    );
    expect(emailedLinkNextPage(link("/join"))).toBe("/join");
    expect(emailedLinkNextPage(link("/workspaces"))).toBe("/workspaces");
    for (const refused of [
      "/workspaces/",
      "/workspaces?x",
      "//workspaces",
      "//join",
      "/join?x",
      "/joinx",
      "/join#token",
      "/join/",
      "https://evil.example/join",
      "/account",
    ]) {
      expect(emailedLinkNextPage(link(refused)), refused).toBeNull();
    }
    expect(emailedLinkNextPage("http://localhost:1786/api/auth/verify?token=t")).toBeNull();
  });
});

const PASSWORD = "a-real-password-123";
const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
const unique = () => `ba-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function signUp(email: string) {
  return auth.api.signUpEmail({
    body: { email, password: PASSWORD, name: "Test User" },
  });
}

async function sessionCookieFor(email: string): Promise<string> {
  const signin = await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    returnHeaders: true,
  });
  return signin.headers.get("set-cookie")?.split(";")[0] ?? "";
}

// A minimal request handler standing in for the API layer: resolve the actor
// (401 on UnauthorizedError) and otherwise echo ok. This keeps the cookie
// path's request-handler coverage without workspace-auth depending on the
// application server it feeds.
function miniHandler(resolve: ResolveActor, workspaceId: string) {
  return async (request: Request): Promise<Response> => {
    try {
      const actor = await resolve(request, workspaceId);
      return Response.json({ ok: true, userId: actor.userId });
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        return Response.json({ ok: false }, { status: 401 });
      }
      throw error;
    }
  };
}

if (pgAvailable) {
  beforeAll(async () => {
    pool = new Pool({ connectionString: POSTGRES_URL });
    const { readFile } = await import("node:fs/promises");
    const migration = await readFile(
      new URL("../../workspace-postgres/src/db/migrations/0001_better_auth.sql", import.meta.url),
      "utf8",
    );
    await pool.query(migration);
    for (const migration of [
      "0004_account_deletion.sql",
      "0005_credential_fences.sql",
      "0006_session_created_on_database_clock.sql",
      "0007_session_client_kind.sql",
    ]) {
      await pool.query(
        await readFile(
          new URL(`../../workspace-postgres/src/db/migrations/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    }
    auth = createWorkspaceAuth({
      pool,
      baseURL: "http://localhost:1786",
      secret: SECRET,
      sendEmail: async (message) => {
        sent.push(message);
      },
    });
  });

  afterAll(async () => {
    await pool.end();
  });
}

describeWithPostgres("closed sign-up", () => {
  function closedAuth(
    admission: SignUpAdmission,
    asked: string[] = [],
    tokens: Array<string | null> = [],
  ): WorkspaceAuth {
    return createWorkspaceAuth({
      pool,
      baseURL: "http://localhost:1786",
      secret: "test-secret-0123456789abcdef0123456789abcdef",
      sendEmail: async (message) => {
        sent.push(message);
      },
      admitAccount: async (email, inviteToken) => {
        asked.push(email);
        tokens.push(inviteToken);
        return admission;
      },
    });
  }

  it("hands the server the invite-link token the sign-up presented", async () => {
    const tokens: Array<string | null> = [];
    const auth = closedAuth("admitted", [], tokens);
    await auth.api.signUpEmail({
      body: { email: `${unique()}@dohc.test`, password: PASSWORD, name: "Test User" },
      headers: new Headers({ [SIGN_UP_INVITE_LINK_HEADER]: "invite-token-0123456789" }),
    });
    await auth.api.signUpEmail({
      body: { email: `${unique()}@dohc.test`, password: PASSWORD, name: "Test User" },
    });
    expect(tokens).toEqual(["invite-token-0123456789", null]);
  });

  async function accountExists(email: string): Promise<boolean> {
    return ((await pool.query('SELECT 1 FROM "user" WHERE email = $1', [email])).rowCount ?? 0) > 0;
  }

  it("refuses an address the server did not admit and creates no account", async () => {
    const email = `${unique()}@dohc.test`;
    const asked: string[] = [];
    await expect(
      closedAuth("refused", asked).api.signUpEmail({
        body: { email, password: PASSWORD, name: "Test User" },
      }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "SIGN_UP_CLOSED" } });
    expect(asked).toEqual([email]);
    expect(await accountExists(email)).toBe(false);
    expect(sent.some((message) => message.to === email)).toBe(false);
  });

  function emailsTo(email: string): EmailMessage[] {
    return sent.filter((message) => message.to === email);
  }

  async function choosePassword(
    closed: WorkspaceAuth,
    email: string,
    newPassword: string,
  ): Promise<void> {
    const message = lastEmailTo(email);
    expect(message.subject).toBe("Set your dohc password");
    const link = linkIn(message);
    expect(link.pathname).toBe("/account/reset-password");
    await closed.api.resetPassword({
      body: { newPassword, token: link.searchParams.get("token") ?? "" },
    });
  }

  async function submitResetPage(
    closed: WorkspaceAuth,
    email: string,
    body: Record<string, string>,
  ): Promise<Response> {
    const token = linkIn(lastEmailTo(email)).searchParams.get("token") ?? "";
    return closed.handler(
      new Request("http://localhost:1786/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, ...body }),
      }),
    );
  }

  async function nameOf(userId: string): Promise<string | undefined> {
    return (await pool.query<{ name: string }>('SELECT name FROM "user" WHERE id = $1', [userId]))
      .rows[0]?.name;
  }

  it("creates an account the server admitted, with no session until its owner chooses a password from the emailed link", async () => {
    const email = `${unique()}@dohc.test`;
    const closed = closedAuth("admitted");
    const response = await closed.handler(
      new Request("http://localhost:1786/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The closed sign-up page has no name field.
        body: JSON.stringify({
          email,
          password: PASSWORD,
          name: "",
          callbackURL: "/device?user_code=ABCD-EFGH",
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { token: unknown }).token).toBeNull();
    expect(response.headers.get("set-auth-token")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await accountExists(email)).toBe(true);
    expect(linkIn(lastEmailTo(email)).searchParams.get("next")).toBe("/device?user_code=ABCD-EFGH");
    expect(emailsTo(email).map((message) => message.subject)).toEqual(["Set your dohc password"]);

    const emailsBeforeSignIn = emailsTo(email).length;
    await expect(
      closed.api.signInEmail({ body: { email, password: PASSWORD } }),
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "EMAIL_NOT_VERIFIED" },
    });
    await expect(
      closed.api.signInEmail({ body: { email, password: "wrong-password-1" } }),
    ).rejects.toMatchObject({
      statusCode: 401,
      body: { code: "INVALID_EMAIL_OR_PASSWORD" },
    });
    expect(emailsTo(email)).toHaveLength(emailsBeforeSignIn);

    const chosen = "chosen-from-the-link-123";
    await choosePassword(closed, email, chosen);
    const signin = await closed.api.signInEmail({
      body: { email, password: chosen },
      returnHeaders: true,
    });
    const cookie = signin.headers.get("set-cookie")?.split(";")[0] ?? "";
    const device = await closed.api.deviceCode({ body: { client_id: "dohc-desktop" } });
    await closed.api.deviceVerify({ query: { user_code: device.user_code }, headers: { cookie } });
    await closed.api.deviceApprove({ body: { userCode: device.user_code }, headers: { cookie } });
    const token = await closed.api.deviceToken({
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      },
    });
    const session = await closed.api.getSession({
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    expect(session?.user.email).toBe(email);
  });

  it("never lets a password typed by someone else outlast the owner's emailed link", async () => {
    const email = `${unique()}@dohc.test`;
    const closed = closedAuth("admitted");
    const attackerPassword = "attacker-password-aaa";
    const ownerPassword = "owner-password-bbb";

    await closed.api.signUpEmail({ body: { email, password: attackerPassword, name: "Attacker" } });
    const before = emailsTo(email).length;
    const duplicate = await closed.api.signUpEmail({
      body: { email, password: ownerPassword, name: "Owner" },
    });
    expect(duplicate.token).toBeNull();
    expect(emailsTo(email).length).toBe(before + 1);
    await closed.api.sendVerificationEmail({ body: { email } });
    expect(emailsTo(email).length).toBe(before + 2);
    expect(
      emailsTo(email).every((message) => linkIn(message).pathname === "/account/reset-password"),
    ).toBe(true);

    await choosePassword(closed, email, ownerPassword);

    await expect(
      closed.api.signInEmail({ body: { email, password: attackerPassword } }),
    ).rejects.toMatchObject({
      statusCode: 401,
    });
    const signin = await closed.api.signInEmail({ body: { email, password: ownerPassword } });
    expect(signin.user.emailVerified).toBe(true);
  });

  it("takes the account's name from the owner's emailed link, never from an earlier sign-up", async () => {
    const email = `${unique()}@dohc.test`;
    const closed = closedAuth("admitted");
    const { user } = await closed.api.signUpEmail({
      body: { email, password: "attacker-password-aaa", name: "Mallory" },
    });
    await closed.api.signUpEmail({
      body: { email, password: "owner-password-bbb", name: "Owner" },
    });
    expect(linkIn(lastEmailTo(email)).searchParams.get("setup")).toBe("1");

    const response = await submitResetPage(closed, email, {
      newPassword: "owner-password-bbb",
      name: "  Ada   Lovelace ",
    });
    expect(response.status).toBe(200);
    expect(await nameOf(user.id)).toBe("Ada Lovelace");
  });

  it("keeps each concurrent setup's name to its own account", async () => {
    const closed = closedAuth("admitted");
    const named = `${unique()}@dohc.test`;
    const unnamed = `${unique()}@dohc.test`;
    const first = await closed.api.signUpEmail({
      body: { email: named, password: "attacker-password-aaa", name: "Mallory" },
    });
    const second = await closed.api.signUpEmail({
      body: { email: unnamed, password: "attacker-password-aaa", name: "Trudy" },
    });

    const responses = await Promise.all([
      submitResetPage(closed, named, { newPassword: "owner-password-bbb", name: "Ada" }),
      submitResetPage(closed, unnamed, { newPassword: "owner-password-ccc" }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await nameOf(first.user.id)).toBe("Ada");
    expect(await nameOf(second.user.id)).toBe("");
  });

  it("never renames a verified account from a password reset, even with a name in the request", async () => {
    const email = `${unique()}@dohc.test`;
    const closed = closedAuth("admitted");
    const { user } = await closed.api.signUpEmail({
      body: { email, password: PASSWORD, name: "" },
    });
    await submitResetPage(closed, email, { newPassword: "owner-password-bbb", name: "Ada" });

    await closed.api.requestPasswordReset({ body: { email } });
    expect(linkIn(lastEmailTo(email)).searchParams.get("setup")).toBeNull();
    const response = await submitResetPage(closed, email, {
      newPassword: "another-password-ddd",
      name: "Mallory",
    });
    expect(response.status).toBe(200);
    expect(await nameOf(user.id)).toBe("Ada");
  });

  it("signs out every session before it verifies the address, so a failure between the two leaves nobody signed in", async () => {
    const email = `${unique()}@dohc.test`;
    const { token, user } = await signUp(email);
    const bearer = { authorization: `Bearer ${token}` };
    expect(await auth.api.getSession({ headers: bearer })).not.toBeNull();

    const closed = closedAuth("admitted");
    await closed.api.requestPasswordReset({ body: { email } });
    const { internalAdapter } = await closed.$context;
    const verify = vi
      .spyOn(internalAdapter, "updateUser")
      .mockRejectedValueOnce(new Error("The database went away."));
    try {
      await expect(choosePassword(closed, email, "owner-password-ccc")).rejects.toThrow(
        "The database went away.",
      );
      expect(verify).toHaveBeenCalledWith(user.id, { name: "", emailVerified: true });
    } finally {
      verify.mockRestore();
    }

    expect(await closed.api.getSession({ headers: bearer })).toBeNull();
    const state = await pool.query<{ emailVerified: boolean; sessions: number }>(
      'SELECT "emailVerified", (SELECT count(*) FROM "session" WHERE "userId" = $1)::int AS sessions FROM "user" WHERE id = $1',
      [user.id],
    );
    expect(state.rows).toEqual([{ emailVerified: false, sessions: 0 }]);
  });

  it("refuses a verification link sent while sign-up was open", async () => {
    const email = `${unique()}@dohc.test`;
    await signUp(email);
    const token = linkIn(lastEmailTo(email)).searchParams.get("token") ?? "";
    await expect(
      closedAuth("admitted").api.verifyEmail({ query: { token } }),
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "PASSWORD_LINK_REQUIRED" },
    });
    await expect(
      auth.api.signInEmail({ body: { email, password: PASSWORD } }),
    ).resolves.toMatchObject({
      user: { emailVerified: false },
    });
  });

  it("asks the person to try again when the server cannot check invites", async () => {
    const email = `${unique()}@dohc.test`;
    await expect(
      closedAuth("unavailable").api.signUpEmail({
        body: { email, password: PASSWORD, name: "Test User" },
      }),
    ).rejects.toMatchObject({ statusCode: 503, body: { code: "SIGN_UP_CHECK_UNAVAILABLE" } });
    expect(await accountExists(email)).toBe(false);
  });
});

describeWithPostgres("account email", () => {
  it("starts a session after a password change that consent counts as current", async () => {
    // Better Auth leaves the session's start on this database's clock to Postgres.
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    await auth.api.requestPasswordReset({ body: { email } });
    const link = linkIn(lastEmailTo(email));
    const newPassword = "another-real-password-456";
    await auth.api.resetPassword({
      body: { newPassword, token: link.searchParams.get("token") ?? "" },
    });
    const signin = await auth.api.signInEmail({ body: { email, password: newPassword } });
    const session = await pool.query<{ id: string }>(`select id from "session" where token = $1`, [
      signin.token,
    ]);
    const credentials = await createPostgresCredentialFence(pool).readConsentCredentials(
      user.id,
      session.rows[0]!.id,
    );
    expect(credentials?.epoch).toBeGreaterThan(0);
    expect(credentials?.sessionCurrent).toBe(true);
  });

  it("answers a reset request for an unknown address without sending mail", async () => {
    const email = `${unique()}@dohc.test`;
    await auth.api.requestPasswordReset({ body: { email } });
    expect(sent.some((message) => message.to === email)).toBe(false);
  });
});

describeWithPostgres("device authorization flow (desktop login)", () => {
  it("denies the token when the user denies the code", async () => {
    const email = `${unique()}@dohc.test`;
    await signUp(email);
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });

    const cookie = await sessionCookieFor(email);
    await auth.api.deviceVerify({
      query: { user_code: device.user_code },
      headers: { cookie },
    });
    await auth.api.deviceDeny({
      body: { userCode: device.user_code },
      headers: { cookie },
    });

    await expect(
      auth.api.deviceToken({
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: device.device_code,
          client_id: "dohc-desktop",
        },
      }),
    ).rejects.toMatchObject({ body: { error: "access_denied" } });
  });
});

describeWithPostgres("session validation middleware shape", () => {
  it("ResolveActor maps a Bearer session to the downstream Actor and 401s everything else", async () => {
    const email = `${unique()}@dohc.test`;
    const signup = await signUp(email);
    const signin = await auth.api.signInEmail({
      body: { email, password: PASSWORD },
    });
    const resolve = createSessionActorResolver(auth);

    const actor = await resolve(
      new Request("http://localhost/workspaces/ws-1/files", {
        headers: { authorization: `Bearer ${signin.token}` },
      }),
      "ws-1",
    );
    expect(actor).toMatchObject({ userId: signup.user.id, workspaceId: "ws-1" });

    // Missing/expired/invalid tokens are rejected with the unauthorized shape
    // the API layer maps to a 401 — identity never falls back to client input.
    await expect(
      resolve(new Request("http://localhost/workspaces/ws-1/files"), "ws-1"),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(
      resolve(
        new Request("http://localhost/x", { headers: { authorization: "Bearer bogus" } }),
        "ws-1",
      ),
    ).rejects.toMatchObject({ statusCode: 401, message: "unauthorized" });
  });
});

describe("Better Auth's session list", () => {
  it("answers 404, because its answer would carry every session's token", async () => {
    // The disabled path answers before any database read, so this pool never connects.
    const idle = new Pool({ connectionString: "postgres://nobody@127.0.0.1:1/none" });
    const offline = createWorkspaceAuth({
      pool: idle,
      baseURL: "http://localhost:1786",
      secret: "test-secret-0123456789abcdef0123456789abcdef",
    });
    const response = await offline.handler(
      new Request("http://localhost:1786/api/auth/list-sessions", {
        headers: { authorization: "Bearer any" },
      }),
    );
    expect(response.status).toBe(404);
    expect(
      (
        await offline.handler(
          new Request("http://localhost:1786/api/auth/revoke-sessions", { method: "POST" }),
        )
      ).status,
      "a neighbouring route",
    ).toBe(401);
    await idle.end();
  });
});

describeWithPostgres("an account's sessions", () => {
  async function signIn(email: string, userAgent: string) {
    return auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: { "user-agent": userAgent },
    });
  }

  it("lists the account's sessions with their client and no token", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    await pool.query('delete from "session" where "userId" = $1', [user.id]);
    const desktop = await signIn(email, "dohc-desktop/1");
    const phone = await signIn(email, "dohc-mobile/1");
    const listed = await createPostgresAccountSessions(pool).list(user.id);
    expect(listed.map((session) => Object.keys(session).sort())).toEqual([
      ["clientKind", "createdAtMs", "sessionId", "userAgent"],
      ["clientKind", "createdAtMs", "sessionId", "userAgent"],
    ]);
    expect(new Set(listed.map((session) => session.userAgent))).toEqual(
      new Set(["dohc-desktop/1", "dohc-mobile/1"]),
    );
    expect(listed.map((session) => session.clientKind)).toEqual(["browser", "browser"]);
    expect(JSON.stringify(listed)).not.toContain(desktop.token);
    expect(JSON.stringify(listed)).not.toContain(phone.token);
  });

  it("revokes only the account's own sessions, and only while the caller's is current", async () => {
    const anaEmail = `${unique()}@dohc.test`;
    const { user: ana } = await signUp(anaEmail);
    const benEmail = `${unique()}@dohc.test`;
    const { user: ben } = await signUp(benEmail);
    const sessions = createPostgresAccountSessions(pool);
    const sessionOf = async (token: string) =>
      (await auth.api.getSession({ headers: { authorization: `Bearer ${token}` } }))?.session.id;
    const anaPhone = await signIn(anaEmail, "phone");
    const anaDesktop = await signIn(anaEmail, "desktop");
    const benPhone = await signIn(benEmail, "phone");
    const [phoneId, desktopId, benId] = [
      await sessionOf(anaPhone.token),
      await sessionOf(anaDesktop.token),
      await sessionOf(benPhone.token),
    ];

    expect(
      await sessions.revoke({ userId: ana.id, callerSessionId: phoneId!, sessionId: benId! }),
    ).toBeNull();
    expect(await sessionOf(benPhone.token)).toBe(benId);
    expect(
      await sessions.revoke({ userId: ben.id, callerSessionId: phoneId!, sessionId: benId! }),
      "a caller from another account",
    ).toBeNull();
    expect(await sessionOf(benPhone.token)).toBe(benId);

    const expiryOf = async (id: string) =>
      (
        await pool.query<{ expiresAt: Date }>('select "expiresAt" from "session" where "id" = $1', [
          id,
        ])
      ).rows[0]!.expiresAt.getTime();
    const desktopExpiry = await expiryOf(desktopId!);
    expect(
      await sessions.revoke({ userId: ana.id, callerSessionId: phoneId!, sessionId: desktopId! }),
      "the revoked session's expiry",
    ).toBe(desktopExpiry);
    expect(await sessionOf(anaDesktop.token)).toBeUndefined();
    expect(
      await sessions.revoke({ userId: ana.id, callerSessionId: desktopId!, sessionId: phoneId! }),
      "a signed-out caller",
    ).toBeNull();

    expect(
      await sessions.revoke({ userId: ana.id, callerSessionId: phoneId!, sessionId: phoneId! }),
    ).toEqual(expect.any(Number));
    expect(await sessionOf(anaPhone.token)).toBeUndefined();
  });

  it("neither lists nor revokes an expired session, and an expired caller revokes nothing", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    await pool.query('delete from "session" where "userId" = $1', [user.id]);
    const sessions = createPostgresAccountSessions(pool);
    const current = await signIn(email, "current");
    const expired = await signIn(email, "expired");
    const idOf = async (token: string) =>
      (await pool.query<{ id: string }>('select "id" from "session" where "token" = $1', [token]))
        .rows[0]!.id;
    const [currentId, expiredId] = [await idOf(current.token), await idOf(expired.token)];
    await pool.query(
      `update "session" set "expiresAt" = now() - interval '1 minute' where "id" = $1`,
      [expiredId],
    );
    const exists = async (id: string) =>
      (await pool.query('select 1 from "session" where "id" = $1', [id])).rowCount === 1;

    expect((await sessions.list(user.id)).map((session) => session.sessionId)).toEqual([currentId]);
    expect(
      await sessions.revoke({ userId: user.id, callerSessionId: currentId, sessionId: expiredId }),
    ).toBeNull();
    expect(await exists(expiredId)).toBe(true);
    expect(
      await sessions.revoke({ userId: user.id, callerSessionId: expiredId, sessionId: currentId }),
      "an expired caller",
    ).toBeNull();
    expect(await exists(currentId)).toBe(true);
  });

  it("reads sessions by ID without a cache, expired ones included", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    const sessions = createPostgresAccountSessions(pool);
    const signedIn = await signIn(email, "phone");
    const { id } = (
      await pool.query<{ id: string }>('select "id" from "session" where "token" = $1', [
        signedIn.token,
      ])
    ).rows[0]!;
    await pool.query(
      `update "session" set "expiresAt" = now() - interval '1 minute' where "id" = $1`,
      [id],
    );
    const read = await sessions.read([id, "missing-session"]);
    expect([...read.keys()]).toEqual([id]);
    expect(read.get(id)).toMatchObject({ userId: user.id, clientKind: "browser" });
    expect(read.get(id)!.expiresAtMs).toBeLessThan(Date.now());
    await pool.query('delete from "session" where "id" = $1', [id]);
    expect((await sessions.read([id])).size).toBe(0);
    expect((await sessions.read([])).size).toBe(0);
  });
});

describeWithPostgres("the sync relay's session check", () => {
  it("reads the session and its user in one query, as one consistent read", async () => {
    const email = `${unique()}@dohc.test`;
    const { token, user } = await signUp(email);
    const queries: string[] = [];
    let beforeUserRead = async () => {};
    const relayPool = new Pool({
      connectionString: POSTGRES_URL,
      onConnect(client) {
        const send = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        client.query = (async (query: string | { text: string }, ...rest: unknown[]) => {
          const text = typeof query === "string" ? query : query.text;
          if (text.includes('"user"')) await beforeUserRead();
          queries.push(text);
          return send(query, ...rest);
        }) as typeof client.query;
      },
    });
    onTestFinished(() => relayPool.end());
    const relay = createWorkspaceAuth({
      pool: relayPool,
      baseURL: "http://localhost:1786",
      secret: SECRET,
      joinedReads: true,
    });
    const check = async () => {
      queries.length = 0;
      return relay.api.getSession({ headers: { authorization: `Bearer ${token}` } });
    };

    const session = await check();
    expect(queries).toHaveLength(1);
    expect(session?.user.id).toBe(user.id);
    expect(session).toEqual(
      await auth.api.getSession({ headers: { authorization: `Bearer ${token}` } }),
    );

    // The daily extension adds its own write.
    await pool.query(
      `update "session" set "expiresAt" = now() + interval '3 days' where "token" = $1`,
      [token],
    );
    expect((await check())?.user.id).toBe(user.id);
    expect(queries).toHaveLength(2);

    // The session and its user come from the same moment.
    beforeUserRead = async () => {
      await pool.query('delete from "session" where "token" = $1', [token]);
    };
    expect(await check()).toBeNull();
  });
});

describeWithPostgres("browser cookie sessions (web client)", () => {
  it("resolves the route-level actor from a signed-in cookie jar and 401s anonymous requests", async () => {
    const email = `${unique()}@dohc.test`;
    const signup = await signUp(email);
    const cookie = await sessionCookieFor(email);

    // getSession reads the session cookie the same way it reads a Bearer
    // token, so the same resolver serves the browser web client.
    const resolve = createSessionActorResolver(auth);
    const actor = await resolve(
      new Request("http://localhost:1786/workspaces/ws-cookie/files", { headers: { cookie } }),
      "ws-cookie",
    );
    expect(actor).toMatchObject({ userId: signup.user.id, workspaceId: "ws-cookie" });

    // Route-level: a request handler built on this resolver serves a
    // cookie-authenticated request and 401s an anonymous one (the same
    // resolver the API layer wires in).
    const handler = miniHandler(resolve, "ws-cookie");
    const response = await handler(
      new Request("http://localhost:1786/workspaces/ws-cookie/files", { headers: { cookie } }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, userId: signup.user.id });

    const anonymous = await handler(
      new Request("http://localhost:1786/workspaces/ws-cookie/files"),
    );
    expect(anonymous.status).toBe(401);
  });
});

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** Signs in through the device flow as `clientId`, approved from a browser session. */
async function deviceSignIn(clientId: string, email: string): Promise<string> {
  const cookie = await sessionCookieFor(email);
  const device = await auth.api.deviceCode({ body: { client_id: clientId } });
  await auth.api.deviceVerify({ query: { user_code: device.user_code }, headers: { cookie } });
  await auth.api.deviceApprove({ body: { userCode: device.user_code }, headers: { cookie } });
  const token = await auth.api.deviceToken({
    body: { grant_type: DEVICE_GRANT, device_code: device.device_code, client_id: clientId },
  });
  return token.access_token;
}

async function kindOf(token: string): Promise<string | undefined> {
  const result = await pool.query<{ clientKind: string }>(
    'select "clientKind" from "session" where "token" = $1',
    [token],
  );
  return result.rows[0]?.clientKind;
}

/** The session cookie a browser would hold for `token`, signed as Better Auth signs it. */
async function signedCookieFor(token: string, email: string): Promise<string> {
  const name = (await sessionCookieFor(email)).split("=")[0];
  const signature = createHmac("sha256", SECRET).update(token).digest("base64");
  return `${name}=${encodeURIComponent(`${token}.${signature}`)}`;
}

describeWithPostgres("session kinds", () => {
  it("records phone, desktop and browser in the insert that creates each session", async () => {
    const email = `${unique()}@dohc.test`;
    const { token: browser } = await signUp(email);
    const phone = await deviceSignIn("dohc-phone", email);
    const desktop = await deviceSignIn("dohc-desktop", email);
    expect(await kindOf(browser!)).toBe("browser");
    expect(await kindOf(phone)).toBe("phone");
    expect(await kindOf(desktop)).toBe("desktop");
    expect(
      (await auth.api.getSession({ headers: { authorization: `Bearer ${phone}` } }))?.session
        .clientKind,
    ).toBe("phone");
  });

  it("lists each session's kind", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    await deviceSignIn("dohc-phone", email);
    await deviceSignIn("dohc-desktop", email);
    const listed = await createPostgresAccountSessions(pool).list(user.id);
    expect(new Set(listed.map((session) => session.clientKind))).toEqual(
      new Set(["phone", "desktop", "browser"]),
    );
  });

  it("deletes the account's approved codes when it removes another device, and no one else's", async () => {
    const approve = async (email: string) => {
      const cookie = await sessionCookieFor(email);
      const { user_code: userCode, device_code } = await auth.api.deviceCode({
        body: { client_id: "dohc-phone" },
      });
      await auth.api.deviceVerify({ query: { user_code: userCode }, headers: { cookie } });
      await auth.api.deviceApprove({ body: { userCode }, headers: { cookie } });
      return () =>
        auth.api.deviceToken({
          body: { grant_type: DEVICE_GRANT, device_code, client_id: "dohc-phone" },
        });
    };
    const idOf = async (token: string) =>
      (await auth.api.getSession({ headers: { authorization: `Bearer ${token}` } }))!.session.id;
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    const otherEmail = `${unique()}@dohc.test`;
    await signUp(otherEmail);
    const callerSessionId = await idOf(await deviceSignIn("dohc-desktop", email));
    const lost = await idOf(await deviceSignIn("dohc-phone", email));
    const collect = await approve(email);
    const collectOther = await approve(otherEmail);
    const sessions = createPostgresAccountSessions(pool);
    const revoke = (sessionId: string) =>
      sessions.revoke({ userId: user.id, callerSessionId, sessionId });

    // Removing nothing deletes no code.
    expect(await revoke("no-such-session")).toBeNull();
    expect((await collect()).access_token).toBeTruthy();

    const collectAfter = await approve(email);
    expect(await revoke(lost)).toEqual(expect.any(Number));
    await expect(collectAfter()).rejects.toMatchObject({ body: { error: "invalid_grant" } });
    expect((await collectOther()).access_token).toBeTruthy();

    // Signing itself out leaves a sign-in someone just approved elsewhere.
    const collectElsewhere = await approve(email);
    expect(await revoke(callerSessionId)).toEqual(expect.any(Number));
    expect((await collectElsewhere()).access_token).toBeTruthy();
  });

  it("lets a phone sign in, read its session and sign out, and nothing more", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    const phone = await deviceSignIn("dohc-phone", email);
    const get = await auth.handler(
      new Request("http://localhost:1786/api/auth/get-session", {
        headers: { authorization: `Bearer ${phone}` },
      }),
    );
    expect(get.status).toBe(200);
    expect(((await get.json()) as { user: { id: string } }).user.id).toBe(user.id);
    const headers = { authorization: `Bearer ${phone}` };
    await expect(
      auth.api.updateUser({ body: { name: "Changed by a phone" }, headers }),
    ).rejects.toMatchObject({ body: { code: "PHONE_SESSION_REFUSED" } });
    await auth.api.signOut({ headers });
    expect(await kindOf(phone)).toBeUndefined();
  });

  it("refuses a phone session at device approval, whichever way the credential arrives", async () => {
    const email = `${unique()}@dohc.test`;
    await signUp(email);
    const phone = await deviceSignIn("dohc-phone", email);
    const browserCookie = await sessionCookieFor(email);
    const signature = createHmac("sha256", SECRET).update(phone).digest("base64");
    const shapes: Record<string, Record<string, string>> = {
      bearer: { authorization: `Bearer ${phone}` },
      "lowercase scheme": { authorization: `bearer ${phone}` },
      "signed bearer": { authorization: `Bearer ${encodeURIComponent(`${phone}.${signature}`)}` },
      cookie: { cookie: await signedCookieFor(phone, email) },
      "phone bearer beside a browser cookie": {
        authorization: `Bearer ${phone}`,
        cookie: browserCookie,
      },
    };
    for (const [shape, headers] of Object.entries(shapes)) {
      // A stolen phone token starts a desktop sign-in and tries to approve it itself.
      const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });
      await expect(
        auth.api.deviceVerify({ query: { user_code: device.user_code }, headers }),
        shape,
      ).rejects.toMatchObject({ body: { code: "PHONE_SESSION_REFUSED" } });
      await expect(
        auth.api.deviceApprove({ body: { userCode: device.user_code }, headers }),
        shape,
      ).rejects.toMatchObject({ body: { code: "PHONE_SESSION_REFUSED" } });
      await expect(
        auth.api.deviceToken({
          body: {
            grant_type: DEVICE_GRANT,
            device_code: device.device_code,
            client_id: "dohc-desktop",
          },
        }),
        shape,
      ).rejects.toMatchObject({ body: { error: "authorization_pending" } });
    }
  });

  it("never changes a session's kind", async () => {
    const email = `${unique()}@dohc.test`;
    await signUp(email);
    const phone = await deviceSignIn("dohc-phone", email);
    const { internalAdapter } = await auth.$context;
    await expect(
      internalAdapter.updateSession(phone, { clientKind: "desktop" }),
    ).rejects.toMatchObject({ body: { code: "SESSION_KIND_FIXED" } });
    const { token: browser } = await auth.api.signInEmail({ body: { email, password: PASSWORD } });
    const update = await auth.handler(
      new Request("http://localhost:1786/api/auth/update-session", {
        method: "POST",
        headers: { authorization: `Bearer ${browser}`, "content-type": "application/json" },
        body: JSON.stringify({ clientKind: "desktop" }),
      }),
    );
    expect(update.status).toBeGreaterThanOrEqual(400);
    expect(await kindOf(phone)).toBe("phone");
    expect(await kindOf(browser)).toBe("browser");
  });

  it("accepts only the phone and desktop clients, and keeps a code to the client it was issued to", async () => {
    const email = `${unique()}@dohc.test`;
    await signUp(email);
    for (const clientId of ["desktop", "dohc-browser"])
      await expect(
        auth.api.deviceCode({ body: { client_id: clientId } }),
        clientId,
      ).rejects.toMatchObject({ body: { error: "invalid_client" } });
    const cookie = await sessionCookieFor(email);
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-phone" } });
    await auth.api.deviceVerify({ query: { user_code: device.user_code }, headers: { cookie } });
    await auth.api.deviceApprove({ body: { userCode: device.user_code }, headers: { cookie } });
    // A phone's code can't be exchanged for a desktop session.
    await expect(
      auth.api.deviceToken({
        body: {
          grant_type: DEVICE_GRANT,
          device_code: device.device_code,
          client_id: "dohc-desktop",
        },
      }),
    ).rejects.toMatchObject({ body: { error: "invalid_grant" } });
    const token = await auth.api.deviceToken({
      body: { grant_type: DEVICE_GRANT, device_code: device.device_code, client_id: "dohc-phone" },
    });
    expect(await kindOf(token.access_token)).toBe("phone");
  });

  it("gives the phone's session only to the phone-capable account resolver", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    const phone = await deviceSignIn("dohc-phone", email);
    const desktop = await deviceSignIn("dohc-desktop", email);
    const request = (token: string) =>
      new Request("http://localhost/sync/ws-1/files", {
        headers: { authorization: `Bearer ${token}` },
      });
    await expect(createSessionActorResolver(auth)(request(phone), "ws-1")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    await expect(createAccountSessionResolver(auth)(request(phone))).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    await expect(
      createPhoneCapableAccountSessionResolver(auth)(request(phone)),
    ).resolves.toMatchObject({
      userId: user.id,
      clientKind: "phone",
    });
    await expect(createSessionActorResolver(auth)(request(desktop), "ws-1")).resolves.toMatchObject(
      {
        userId: user.id,
        workspaceId: "ws-1",
        signIn: { clientKind: "desktop" },
      },
    );
    await expect(createAccountSessionResolver(auth)(request(desktop))).resolves.toMatchObject({
      clientKind: "desktop",
    });
  });

  it("finds a phone sign-in current only while its row exists, is unexpired and is a phone's", async () => {
    const email = `${unique()}@dohc.test`;
    const { user } = await signUp(email);
    const { user: other } = await signUp(`${unique()}@dohc.test`);
    const sessionIdOf = async (token: string) =>
      (await pool.query<{ id: string }>('select "id" from "session" where "token" = $1', [token]))
        .rows[0]!.id;
    const sessions = createPostgresAccountSessions(pool);
    const current = (userId: string, sessionId: string) =>
      sessions.phoneSessionIsCurrent({ userId, sessionId }, new Request("https://relay.test/"));
    const phone = await sessionIdOf(await deviceSignIn("dohc-phone", email));
    const desktop = await sessionIdOf(await deviceSignIn("dohc-desktop", email));
    expect(await current(user.id, phone)).toBe(true);
    expect(await current(other.id, phone)).toBe(false);
    expect(await current(user.id, desktop)).toBe(false);
    await pool.query(
      `update "session" set "expiresAt" = now() - interval '1 second' where "id" = $1`,
      [phone],
    );
    expect(await current(user.id, phone)).toBe(false);
    const deleted = await sessionIdOf(await deviceSignIn("dohc-phone", email));
    expect(await current(user.id, deleted)).toBe(true);
    await pool.query('delete from "session" where "id" = $1', [deleted]);
    expect(await current(user.id, deleted)).toBe(false);
  });
});
