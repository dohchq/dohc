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
const sent: EmailMessage[] = [];
// Better Auth keeps one rate-limit table per process, so each request comes
// from its own address.
let address = 0;
const clientIp = () => `2001:db8:0:${(++address).toString(16)}::1`;
const unique = () => `oc-${Date.now()}-${Math.floor(Math.random() * 1e6)}@dohc.test`;

if (pgAvailable) {
  beforeAll(async () => {
    pool = new Pool({ connectionString: POSTGRES_URL });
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
    await pool.end();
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
    socialProviders: { github: { clientId: "github-client", clientSecret: "github-secret" } },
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
  profile: { email: string; verified: boolean },
): Promise<Response> {
  const start = await post(auth, "/sign-in/social", {
    provider: "github",
    callbackURL: "/account",
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";
  const realFetch = globalThis.fetch;
  const id = Math.floor(Math.random() * 1e9);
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
  it("creates a verified browser sign-in and stores the provider's token encrypted", async () => {
    const auth = authWith();
    const email = unique();
    const response = await githubSignIn(auth, { email, verified: true });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/\/account$/);
    const created = await user(email);
    expect(created).toMatchObject({ emailVerified: true, name: "Octo Cat" });
    const account = await pool.query<{ accessToken: string | null }>(
      `SELECT "accessToken" FROM account WHERE "userId" = $1 AND "providerId" = 'github'`,
      [created!.id],
    );
    expect(account.rows[0]?.accessToken).toBeTruthy();
    expect(account.rows[0]?.accessToken).not.toContain("gh-plain-access-token");
    const kinds = await pool.query<{ clientKind: string }>(
      'SELECT "clientKind" FROM session WHERE "userId" = $1',
      [created!.id],
    );
    expect(kinds.rows.map((row) => row.clientKind)).toEqual(["browser"]);
  });

  it("refuses an address the provider has not verified", async () => {
    const auth = authWith();
    const email = unique();
    const response = await githubSignIn(auth, { email, verified: false });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/account/sign-in?error=1");
    expect(await user(email)).toBeUndefined();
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

  it("refuses an ID token in place of the browser round trip", async () => {
    const response = await post(authWith(), "/sign-in/social", {
      provider: "github",
      idToken: { token: "forged" },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "SIGN_IN_KIND_UNKNOWN" });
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
