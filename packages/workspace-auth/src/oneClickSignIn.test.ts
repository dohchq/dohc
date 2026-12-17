import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEV_POSTGRES_URL } from "./devPostgres";
import {
  CLIENT_IP_HEADER,
  createWorkspaceAuth,
  MAGIC_LINK_TTL_SECONDS,
  type WorkspaceAuth,
} from "./betterAuth";
import type { SignUpAdmission } from "./signUp";
import type { EmailMessage } from "./smtp";

// Google, GitHub and emailed sign-in links, against the real Better Auth
// tables. Same Postgres requirement as betterAuth.test.ts.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const BASE = "http://localhost:1786";
const SECRET = "one-click-test-secret-0123456789abcdef0123";

const probe = new Client({ connectionString: POSTGRES_URL, connectionTimeoutMillis: 30_000 });
let pgAvailable = false;
try {
  await probe.connect();
  await probe.end();
  pgAvailable = true;
} catch (error) {
  if (process.env.DOHC_REQUIRE_POSTGRES === "1")
    throw new Error(`DOHC_REQUIRE_POSTGRES=1 but no Postgres is reachable at ${POSTGRES_URL}.`, {
      cause: error,
    });
}
const describeWithPostgres = describe.skipIf(!pgAvailable);

let pool: Pool;
let admin: Client;
const schema = "one_click_" + randomUUID().replaceAll("-", "");
const sent: EmailMessage[] = [];
// Better Auth keeps one rate-limit table per process, so each request comes
// from its own address.
let address = 0;
const clientIp = () => `2001:db8:0:${(++address).toString(16)}::1`;
const unique = () => `oc-${Date.now()}-${Math.floor(Math.random() * 1e6)}@dohc.test`;

if (pgAvailable) {
  beforeAll(async () => {
    admin = new Client({ connectionString: POSTGRES_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: POSTGRES_URL, options: "-c search_path=" + schema });
    for (const migration of [
      "0001_better_auth.sql",
      "0004_account_deletion.sql",
      "0005_credential_fences.sql",
      "0006_session_created_on_database_clock.sql",
      "0007_session_client_kind.sql",
    ])
      await pool.query(
        await readFile(
          new URL(`../../workspace-postgres/src/db/migrations/${migration}`, import.meta.url),
          "utf8",
        ),
      );
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.end();
  });
}
afterEach(() => {
  vi.restoreAllMocks();
});

function authWith(
  options: {
    admission?: () => SignUpAdmission;
    asked?: string[];
    events?: string[];
  } = {},
): WorkspaceAuth {
  return createWorkspaceAuth({
    pool,
    baseURL: BASE,
    secret: SECRET,
    sendEmail: async (message) => {
      sent.push(message);
    },
    magicLink: true,
    socialProviders: {
      github: { clientId: "github-client", clientSecret: "github-secret" },
      google: { clientId: "google-client", clientSecret: "google-secret" },
    },
    onAuthEvent: (event) => options.events?.push(event.kind),
    accountDeletion: {
      preview: async () => ({ previewToken: "preview", passwordRequired: true }),
      delete: async (_user, _token, confirmPassword) => {
        await confirmPassword();
        return { finished: true };
      },
    },
    ...(options.admission
      ? {
          admitAccount: async (email: string) => {
            options.asked?.push(email);
            return options.admission!();
          },
        }
      : {}),
  });
}

const post = (auth: WorkspaceAuth, path: string, body: unknown, cookie?: string) =>
  auth.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CLIENT_IP_HEADER]: clientIp(),
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

async function user(email: string) {
  return (
    await pool.query<{ id: string; name: string; emailVerified: boolean }>(
      'SELECT id, name, "emailVerified" FROM "user" WHERE email = $1',
      [email],
    )
  ).rows[0];
}

function lastLinkTo(email: string): URL {
  const message = [...sent].reverse().find((entry) => entry.to === email);
  if (!message) throw new Error(`no email to ${email}`);
  return new URL(/https?:\/\/\S+/.exec(message.text)![0]);
}

// What the confirmation page's button does: GET the verify route.
async function openLink(auth: WorkspaceAuth, email: string): Promise<Response> {
  const link = lastLinkTo(email);
  expect(link.pathname).toBe("/account/magic-link");
  const token = link.searchParams.get("token") ?? "";
  const verify = new URLSearchParams({
    token,
    callbackURL: "/account",
    errorCallbackURL: "/account/sign-in?error=1",
  });
  return auth.handler(
    new Request(`${BASE}/api/auth/magic-link/verify?${verify.toString()}`, {
      headers: { [CLIENT_IP_HEADER]: clientIp() },
    }),
  );
}

async function githubSignIn(
  auth: WorkspaceAuth,
  profile: { email: string; verified: boolean; id?: number },
  errorCallbackURL?: string,
): Promise<Response> {
  const start = await post(auth, "/sign-in/social", {
    provider: "github",
    callbackURL: "/account",
    ...(errorCallbackURL ? { errorCallbackURL } : {}),
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";
  const realFetch = globalThis.fetch;
  const id = profile.id ?? Math.floor(Math.random() * 1e9);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.startsWith("https://github.com/login/oauth/access_token"))
      return Response.json({ access_token: "gh-plain-access-token", token_type: "bearer" });
    if (href === "https://api.github.com/user")
      return Response.json({ id, login: "octo", name: "Octo Cat", email: profile.email });
    if (href === "https://api.github.com/user/emails")
      return Response.json([{ email: profile.email, primary: true, verified: profile.verified }]);
    return realFetch(input, init);
  });
  return auth.handler(
    new Request(`${BASE}/api/auth/callback/github?code=code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: cookieOf(start), [CLIENT_IP_HEADER]: clientIp() },
    }),
  );
}

// An unsigned ID token: Better Auth reads the code flow's token without checking it.
const idToken = (claims: Record<string, unknown>) =>
  [{ alg: "none" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".";

async function googleSignIn(
  auth: WorkspaceAuth,
  profile: { email: string; verified: boolean },
): Promise<Response> {
  const start = await post(auth, "/sign-in/social", {
    provider: "google",
    callbackURL: "/account",
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.startsWith("https://oauth2.googleapis.com/token"))
      return Response.json({
        access_token: "google-plain-access-token",
        refresh_token: "google-plain-refresh-token",
        id_token: idToken({
          sub: String(Math.floor(Math.random() * 1e9)),
          email: profile.email,
          email_verified: profile.verified,
          name: "Goo Gle",
        }),
        token_type: "Bearer",
        expires_in: 3600,
      });
    return realFetch(input, init);
  });
  return auth.handler(
    new Request(`${BASE}/api/auth/callback/google?code=code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: cookieOf(start), [CLIENT_IP_HEADER]: clientIp() },
    }),
  );
}

async function storedTokens(userId: string, providerId: string) {
  return (
    await pool.query<{
      accessToken: string | null;
      refreshToken: string | null;
      idToken: string | null;
    }>(
      `SELECT "accessToken", "refreshToken", "idToken" FROM account WHERE "userId" = $1 AND "providerId" = $2`,
      [userId, providerId],
    )
  ).rows;
}

describeWithPostgres("emailed sign-in links", () => {
  it("emails a confirmation page, not the token's sign-in route, and signs in from it as a browser", async () => {
    const auth = authWith();
    const email = unique();
    const asked = await post(auth, "/sign-in/magic-link", { email, callbackURL: "/workspaces" });
    expect(asked.status).toBe(200);
    const link = lastLinkTo(email);
    expect(link.searchParams.get("next")).toBe("/workspaces");
    expect(MAGIC_LINK_TTL_SECONDS).toBe(900);
    // Better Auth stores only the token's hash.
    const stored = await pool.query(`SELECT 1 FROM verification WHERE identifier = $1`, [
      link.searchParams.get("token"),
    ]);
    expect(stored.rowCount).toBe(0);

    const opened = await openLink(auth, email);
    expect(opened.status).toBe(302);
    expect(opened.headers.get("location")).toMatch(/\/account$/);
    const created = await user(email);
    expect(created).toMatchObject({ emailVerified: true, name: "" });
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [created!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser"]);
    // A second click finds the token used.
    const again = await openLink(auth, email);
    expect(again.headers.get("location")).toContain("/account/sign-in?error=");
  });

  it("ignores a name typed with someone's address", async () => {
    const auth = authWith();
    const email = unique();
    await post(auth, "/sign-in/magic-link", { email, name: "Mallory" });
    await openLink(auth, email);
    expect((await user(email))?.name).toBe("");
  });

  it("removes the password, sessions and name an unverified account had before its owner opened the link", async () => {
    const auth = authWith();
    const email = unique();
    const squatter = await auth.api.signUpEmail({
      body: { email, password: "squatter-password-1", name: "Squatter" },
      returnHeaders: true,
    });
    const squatterCookie = squatter.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(await auth.api.getSession({ headers: { cookie: squatterCookie } })).not.toBeNull();

    await post(auth, "/sign-in/magic-link", { email });
    expect((await openLink(auth, email)).status).toBe(302);

    const owner = await user(email);
    expect(owner).toMatchObject({ emailVerified: true, name: "" });
    const accounts = await pool.query<{ providerId: string }>(
      'SELECT "providerId" FROM account WHERE "userId" = $1',
      [owner!.id],
    );
    expect(accounts.rows.map((row) => row.providerId)).not.toContain("credential");
    expect(await auth.api.getSession({ headers: { cookie: squatterCookie } })).toBeNull();
    await expect(
      auth.api.signInEmail({ body: { email, password: "squatter-password-1" } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("drops a desktop sign-in the unverified account approved before its owner opened the link", async () => {
    const auth = authWith();
    const email = unique();
    const squatter = await auth.api.signUpEmail({
      body: { email, password: "squatter-password-1", name: "Squatter" },
      returnHeaders: true,
    });
    const squatterCookie = squatter.headers.get("set-cookie")?.split(";")[0] ?? "";
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });
    const claimed = await auth.handler(
      new Request(`${BASE}/api/auth/device?user_code=${encodeURIComponent(device.user_code)}`, {
        headers: { cookie: squatterCookie, [CLIENT_IP_HEADER]: clientIp() },
      }),
    );
    expect(claimed.status).toBe(200);
    expect(
      (await post(auth, "/device/approve", { userCode: device.user_code }, squatterCookie)).status,
    ).toBe(200);

    await post(auth, "/sign-in/magic-link", { email });
    expect((await openLink(auth, email)).status).toBe(302);

    const collected = await post(auth, "/device/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
      client_id: "dohc-desktop",
    });
    expect(collected.status).toBeGreaterThanOrEqual(400);
    const owner = await user(email);
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [owner!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser"]);
  });

  it("refuses a racing device token exchange that consumed an unverified code before magic-link verification finished", async () => {
    const auth = authWith();
    const email = unique();
    const squatter = await auth.api.signUpEmail({
      body: { email, password: "squatter-password-1", name: "Squatter" },
      returnHeaders: true,
    });
    const squatterCookie = squatter.headers.get("set-cookie")?.split(";")[0] ?? "";
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });
    const claimed = await auth.handler(
      new Request(`${BASE}/api/auth/device?user_code=${encodeURIComponent(device.user_code)}`, {
        headers: { cookie: squatterCookie, [CLIENT_IP_HEADER]: clientIp() },
      }),
    );
    expect(claimed.status).toBe(200);
    expect(
      (await post(auth, "/device/approve", { userCode: device.user_code }, squatterCookie)).status,
    ).toBe(200);
    await post(auth, "/sign-in/magic-link", { email });

    // Pause /device/token right after it consumes the approved deviceCode row
    // so magic-link verification completes before /device/token calls createSession.
    const ctx = await auth.$context;
    const origConsumeOne = ctx.adapter.consumeOne.bind(ctx.adapter);
    let releaseExchange!: () => void;
    let consumedResolve!: () => void;
    const consumed = new Promise<void>((resolve) => {
      consumedResolve = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    let intercepted = false;
    ctx.adapter.consumeOne = (async (query) => {
      const result = await origConsumeOne(query);
      if (!intercepted && query.model === "deviceCode") {
        intercepted = true;
        consumedResolve();
        await hold;
      }
      return result;
    }) as typeof ctx.adapter.consumeOne;

    try {
      const exchangePromise = post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      await consumed;
      expect((await openLink(auth, email)).status).toBe(302);
      releaseExchange();
      const exchanged = await exchangePromise;
      expect(exchanged.status).toBeGreaterThanOrEqual(400);
    } finally {
      ctx.adapter.consumeOne = origConsumeOne;
    }

    const owner = await user(email);
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [owner!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser"]);
  });

  it("stops a pending poll before consumption when an unverified approval races it, and verification clears the code", async () => {
    const auth = authWith();
    const email = unique();
    const squatter = await auth.api.signUpEmail({
      body: { email, password: "squatter-password-1", name: "Squatter" },
      returnHeaders: true,
    });
    const squatterCookie = squatter.headers.get("set-cookie")?.split(";")[0] ?? "";
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });
    await post(auth, "/sign-in/magic-link", { email });

    const ctx = await auth.$context;
    const origFindOne = ctx.adapter.findOne.bind(ctx.adapter);
    let initialReadDone!: () => void;
    let releaseAfterInitialRead!: () => void;
    const initialRead = new Promise<void>((resolve) => {
      initialReadDone = resolve;
    });
    const holdAfterInitialRead = new Promise<void>((resolve) => {
      releaseAfterInitialRead = resolve;
    });
    let pausedInitialRead = false;
    ctx.adapter.findOne = (async (query) => {
      const result = await origFindOne(query);
      if (
        !pausedInitialRead &&
        query.model === "deviceCode" &&
        query.where.some((w) => w.field === "deviceCode" && w.value === device.device_code)
      ) {
        pausedInitialRead = true;
        initialReadDone();
        await holdAfterInitialRead;
      }
      return result;
    }) as typeof ctx.adapter.findOne;

    try {
      // Poll begins before device ownership is assigned (status is still pending).
      const exchangePromise = post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      await initialRead;
      const claimed = await auth.handler(
        new Request(`${BASE}/api/auth/device?user_code=${encodeURIComponent(device.user_code)}`, {
          headers: { cookie: squatterCookie, [CLIENT_IP_HEADER]: clientIp() },
        }),
      );
      expect(claimed.status).toBe(200);
      expect(
        (await post(auth, "/device/approve", { userCode: device.user_code }, squatterCookie))
          .status,
      ).toBe(200);
      releaseAfterInitialRead();
      const exchanged = await exchangePromise;
      expect(exchanged.status).toBe(400);
      expect(await exchanged.json()).toMatchObject({ error: "authorization_pending" });
      // Owner verifies via magic link, wiping the squatter's approved device code.
      expect((await openLink(auth, email)).status).toBe(302);
      const retry = await post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      expect(retry.status).toBe(400);
      expect(await retry.json()).toMatchObject({ error: "invalid_grant" });
    } finally {
      ctx.adapter.findOne = origFindOne;
    }

    const owner = await user(email);
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [owner!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser"]);
  });

  it("lets a verified user's approval overlapping a pending poll succeed on the next poll without consuming the code", async () => {
    const auth = authWith();
    const email = unique();
    await post(auth, "/sign-in/magic-link", { email });
    const verified = await openLink(auth, email);
    expect(verified.status).toBe(302);
    const ownerCookie = verified.headers.get("set-cookie")?.split(";")[0] ?? "";
    const device = await auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });

    const ctx = await auth.$context;
    const origFindOne = ctx.adapter.findOne.bind(ctx.adapter);
    let initialReadDone!: () => void;
    let releaseAfterInitialRead!: () => void;
    const initialRead = new Promise<void>((resolve) => {
      initialReadDone = resolve;
    });
    const holdAfterInitialRead = new Promise<void>((resolve) => {
      releaseAfterInitialRead = resolve;
    });
    let pausedInitialRead = false;
    ctx.adapter.findOne = (async (query) => {
      const result = await origFindOne(query);
      if (
        !pausedInitialRead &&
        query.model === "deviceCode" &&
        query.where.some((w) => w.field === "deviceCode" && w.value === device.device_code)
      ) {
        pausedInitialRead = true;
        initialReadDone();
        await holdAfterInitialRead;
      }
      return result;
    }) as typeof ctx.adapter.findOne;

    try {
      const exchangePromise = post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      await initialRead;
      const claimed = await auth.handler(
        new Request(`${BASE}/api/auth/device?user_code=${encodeURIComponent(device.user_code)}`, {
          headers: { cookie: ownerCookie, [CLIENT_IP_HEADER]: clientIp() },
        }),
      );
      expect(claimed.status).toBe(200);
      expect(
        (await post(auth, "/device/approve", { userCode: device.user_code }, ownerCookie)).status,
      ).toBe(200);
      releaseAfterInitialRead();
      const first = await exchangePromise;
      expect(first.status).toBe(400);
      expect(await first.json()).toMatchObject({ error: "authorization_pending" });
      // Polling interval is preserved: an immediate retry receives slow_down.
      const tooFast = await post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      expect(tooFast.status).toBe(400);
      expect(await tooFast.json()).toMatchObject({ error: "slow_down" });
      // Once the polling interval passes, the next poll succeeds and issues a desktop session.
      await pool.query('UPDATE "deviceCode" SET "lastPolledAt" = $1 WHERE "deviceCode" = $2', [
        new Date(Date.now() - 10_000),
        device.device_code,
      ]);
      const second = await post(auth, "/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ access_token: expect.any(String) });
    } finally {
      ctx.adapter.findOne = origFindOne;
    }

    const owner = await user(email);
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1 ORDER BY "clientKind"',
      [owner!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser", "desktop"]);
  });
});

describeWithPostgres("emailed sign-in links on a closed server", () => {
  it("sends nothing to an address it would not admit, and answers the same", async () => {
    const asked: string[] = [];
    const auth = authWith({ admission: () => "refused", asked });
    const email = unique();
    const before = sent.length;
    const answer = await post(auth, "/sign-in/magic-link", { email });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: true });
    expect(asked).toEqual([email]);
    expect(sent.length).toBe(before);
  });

  it("asks again when the link is opened, and creates nothing once the address is refused", async () => {
    let admission: SignUpAdmission = "admitted";
    const events: string[] = [];
    const auth = authWith({ admission: () => admission, events });
    const email = unique();
    await post(auth, "/sign-in/magic-link", { email });
    admission = "refused";
    const refused = await openLink(auth, email);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "SIGN_UP_CLOSED" });
    expect(await user(email)).toBeUndefined();

    admission = "admitted";
    await post(auth, "/sign-in/magic-link", { email });
    expect((await openLink(auth, email)).status).toBe(302);
    expect(await user(email)).toMatchObject({ emailVerified: true });
    expect(events).toContain("signup_completed");
  });

  it("asks nothing for an address that already has an account", async () => {
    const asked: string[] = [];
    const open = authWith();
    const email = unique();
    await post(open, "/sign-in/magic-link", { email });
    await openLink(open, email);
    const closed = authWith({ admission: () => "refused", asked });
    const before = sent.length;
    await post(closed, "/sign-in/magic-link", { email });
    expect(asked).toEqual([]);
    expect(sent.length).toBe(before + 1);
  });
});

describeWithPostgres("GitHub sign-in", () => {
  it("creates a verified browser sign-in and keeps none of the provider's tokens", async () => {
    const auth = authWith();
    const email = unique();
    const id = Math.floor(Math.random() * 1e9);
    const response = await githubSignIn(auth, { email, verified: true, id });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/\/account$/);
    const created = await user(email);
    expect(created).toMatchObject({ emailVerified: true, name: "Octo Cat" });
    expect(await storedTokens(created!.id, "github")).toEqual([
      { accessToken: null, refreshToken: null, idToken: null },
    ]);
    // Signing in again would refresh them.
    vi.restoreAllMocks();
    expect((await githubSignIn(auth, { email, verified: true, id })).status).toBe(302);
    expect(await storedTokens(created!.id, "github")).toEqual([
      { accessToken: null, refreshToken: null, idToken: null },
    ]);
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [created!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser", "browser"]);
  });

  it("refuses an address the provider has not verified", async () => {
    const auth = authWith();
    const email = unique();
    const response = await githubSignIn(auth, { email, verified: false });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/account/sign-in?error=1");
    expect(await user(email)).toBeUndefined();
  });

  it("returns a refused sign-in to the page the sign-in page continues", async () => {
    const response = await githubSignIn(
      authWith(),
      { email: unique(), verified: false },
      "/account/sign-in?error=1&next=%2Fdevice%3Fuser_code%3DABCD-EFGH",
    );
    const failed = new URL(response.headers.get("location")!, BASE);
    expect(failed.pathname).toBe("/account/sign-in");
    expect(failed.searchParams.get("next")).toBe("/device?user_code=ABCD-EFGH");
  });

  it("asks a closed server whether to admit the address", async () => {
    const asked: string[] = [];
    const auth = authWith({ admission: () => "refused", asked });
    const email = unique();
    const response = await githubSignIn(auth, { email, verified: true });
    expect(response.headers.get("location")).toContain("/account/sign-in?error=1");
    expect(asked).toEqual([email]);
    expect(await user(email)).toBeUndefined();
  });

  it("refuses an ID token in place of the browser round trip, for sign-in and linking", async () => {
    const auth = authWith();
    const response = await post(auth, "/sign-in/social", {
      provider: "github",
      idToken: { token: "forged" },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "SIGN_IN_KIND_UNKNOWN" });

    const email = unique();
    await post(auth, "/sign-in/magic-link", { email });
    const cookie = cookieOf(await openLink(auth, email));
    const linked = await post(
      auth,
      "/link-social",
      { provider: "google", idToken: { token: idToken({ email }), accessToken: "plain" } },
      cookie,
    );
    expect(linked.status).toBe(403);
    expect(await linked.json()).toMatchObject({ code: "SIGN_IN_KIND_UNKNOWN" });
    expect(await storedTokens((await user(email))!.id, "google")).toEqual([]);
  });

  it("turns off the routes that hand out provider tokens", async () => {
    for (const path of ["/get-access-token", "/refresh-token", "/account-info"])
      expect((await post(authWith(), path, { providerId: "github" })).status).toBe(404);
  });
});

describeWithPostgres("Google sign-in", () => {
  it("creates a verified browser sign-in and keeps none of Google's tokens", async () => {
    const auth = authWith();
    const email = unique();
    const response = await googleSignIn(auth, { email, verified: true });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/\/account$/);
    const created = await user(email);
    expect(created).toMatchObject({ emailVerified: true, name: "Goo Gle" });
    expect(await storedTokens(created!.id, "google")).toEqual([
      { accessToken: null, refreshToken: null, idToken: null },
    ]);
    const columns = await pool.query(
      `SELECT "accessToken", "refreshToken", "idToken" FROM account WHERE "userId" = $1`,
      [created!.id],
    );
    expect(JSON.stringify(columns.rows)).not.toMatch(/google-plain|eyJ/);
  });

  it("refuses an address Google has not verified", async () => {
    const auth = authWith();
    const email = unique();
    const response = await googleSignIn(auth, { email, verified: false });
    expect(response.headers.get("location")).toContain("/account/sign-in?error=1");
    expect(await user(email)).toBeUndefined();
  });
});

describeWithPostgres("deleting an account without a password", () => {
  it("says whether the account has a password, and asks a passwordless one to set it first", async () => {
    const auth = authWith();
    const email = unique();
    await post(auth, "/sign-in/magic-link", { email });
    const cookie = cookieOf(await openLink(auth, email));
    const preview = await post(auth, "/account/deletion-preview", {}, cookie);
    expect(await preview.json()).toMatchObject({ passwordRequired: true, hasPassword: false });
    const refused = await post(
      auth,
      "/account/delete",
      { previewToken: "preview", password: "anything-1" },
      cookie,
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "PASSWORD_NOT_SET" });

    // A credential row without a password is still no password.
    await pool.query(
      `INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt") VALUES ($1, $2, 'credential', $2, '', now(), now())`,
      [`empty-${Date.now()}`, (await user(email))!.id],
    );
    const emptyPreview = await post(auth, "/account/deletion-preview", {}, cookie);
    expect(await emptyPreview.json()).toMatchObject({ hasPassword: false });

    const withPassword = unique();
    const signedUp = await auth.api.signUpEmail({
      body: { email: withPassword, password: "a-real-password-123", name: "Pat" },
      returnHeaders: true,
    });
    const passwordCookie = signedUp.headers.get("set-cookie")?.split(";")[0] ?? "";
    const passwordPreview = await post(auth, "/account/deletion-preview", {}, passwordCookie);
    expect(await passwordPreview.json()).toMatchObject({ hasPassword: true });
  });
});
