import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { CLIENT_IP_HEADER, createWorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import { createRouter, type AuthGateway } from "./routes";

// The emailed sign-in link's confirmation form against real Better Auth tables.
const connectionString = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
const probe = new Client({ connectionString, connectionTimeoutMillis: 2000 });
let available = false;
try {
  await probe.connect();
  available = true;
} catch (error) {
  if (process.env.DOHC_REQUIRE_POSTGRES === "1") throw error;
} finally {
  await probe.end();
}
const ORIGIN = "http://localhost:1786";

describe.skipIf(!available)("emailed sign-in link confirmation", () => {
  const schema = "magic_link_" + randomUUID().replaceAll("-", "");
  let pool: Pool, admin: Client;
  beforeAll(async () => {
    admin = new Client({ connectionString });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: "-c search_path=" + schema });
    for (const name of ["0001_better_auth.sql", "0007_session_client_kind.sql"])
      await pool.query(
        await readFile(
          new URL(
            "../../../packages/workspace-postgres/src/db/migrations/" + name,
            import.meta.url,
          ),
          "utf8",
        ),
      );
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.end();
  });

  it("signs in from the page's form once, and returns a spent link to sign-in with its next page", async () => {
    const sent: string[] = [];
    const auth = createWorkspaceAuth({
      pool,
      baseURL: ORIGIN,
      secret: "magic-link-route-test-secret-0123456789abcdef",
      trustedOrigins: [ORIGIN],
      sendEmail: async (message) => {
        sent.push(message.text);
      },
      magicLink: true,
    });
    // Exercise Better Auth's production origin/callback URL checks as well.
    (await auth.$context).skipOriginCheck = false;
    // The magic-link path only forwards to the handler, as main.ts does.
    const gateway: AuthGateway = {
      handler: (request) => auth.handler(request),
      api: {
        getSession: ({ headers }) => auth.api.getSession({ headers }),
        deviceVerify: async ({ query, headers }) => ({
          status: (await auth.api.deviceVerify({ query, headers })).status,
          deviceKind: null,
        }),
      },
    };
    const route = createRouter({
      auth: gateway,
      readiness: async () => ({ ok: true, database: "ok", schema: "ok", missingTables: [] }),
      descriptor: { authUrl: ORIGIN, relayUrl: null, shareUrl: null },
      emailTransport: "smtp",
      allowedOrigins: [ORIGIN],
      signIn: { providers: {}, magicLink: true },
    });
    const email = `${randomUUID()}@dohc.test`;
    const next = "/device?user_code=ABCD-EFGH";
    const asked = await route(
      new Request(`${ORIGIN}/api/auth/sign-in/magic-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          [CLIENT_IP_HEADER]: "192.0.2.10",
        },
        body: JSON.stringify({ email, callbackURL: next }),
      }),
    );
    expect(asked.status).toBe(200);
    const link = new URL(/https?:\/\/\S+/.exec(sent.at(-1)!)![0]);
    // A direct cross-site GET to Better Auth's verify endpoint cannot spend the token or mint a session.
    const direct = await route(
      new Request(
        `${ORIGIN}/api/auth/magic-link/verify?token=${encodeURIComponent(link.searchParams.get("token")!)}`,
      ),
    );
    expect(direct.status).toBe(404);
    expect(direct.headers.getSetCookie().join()).not.toContain("session_token=");
    // Following every link on the page spends nothing.
    const pageResponse = await route(new Request(link));
    expect(pageResponse.headers.get("referrer-policy")).toBe("same-origin");
    const shown = await pageResponse.text();
    for (const [, href] of shown.matchAll(/href="([^"]+)"/g))
      expect((await route(new Request(new URL(href!, ORIGIN)))).status).toBeLessThan(500);
    const confirm = () =>
      route(
        new Request(`${ORIGIN}/account/magic-link`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
            [CLIENT_IP_HEADER]: "192.0.2.11",
          },
          body: new URLSearchParams({
            token: link.searchParams.get("token")!,
            next: link.searchParams.get("next")!,
          }).toString(),
        }),
      );
    const signedIn = await confirm();
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toMatch(/\/device\?user_code=ABCD-EFGH$/);
    expect(signedIn.headers.getSetCookie().join()).toContain("session_token=");
    const again = await confirm();
    const failed = new URL(again.headers.get("location")!, ORIGIN);
    expect(failed.pathname).toBe("/account/sign-in");
    expect(failed.searchParams.get("next")).toBe(next);
    expect(again.headers.getSetCookie().join()).not.toContain("session_token=");
    // Behind HTTPS termination, the upstream HTTP request URL differs from
    // `descriptor.authUrl` (`ownOrigin`), yet spent-link redirects still keep `next`.
    const proxiedAgain = await route(
      new Request("http://workspace-api:3001/account/magic-link", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          [CLIENT_IP_HEADER]: "192.0.2.12",
        },
        body: new URLSearchParams({
          token: link.searchParams.get("token")!,
          next: link.searchParams.get("next")!,
        }).toString(),
      }),
    );
    const proxiedFailed = new URL(proxiedAgain.headers.get("location")!, ORIGIN);
    expect(proxiedFailed.pathname).toBe("/account/sign-in");
    expect(proxiedFailed.searchParams.get("next")).toBe(next);
  });
});
