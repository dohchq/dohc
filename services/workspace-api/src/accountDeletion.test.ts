import { postgresReachable } from "./postgres.test-helper";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { beforeAll, afterAll, afterEach, describe, expect, it } from "vitest";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { CLIENT_IP_HEADER, createWorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import {
  accountDeletionPreviewKey,
  mintDeletionPreviewToken,
} from "@dohc/workspace-auth/accountDeletion";
import { createAccountDeletion } from "./accountDeletion";
const connectionString = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;

const secret = "account-deletion-test-secret-at-least-thirty-two-bytes",
  baseURL = "http://localhost:1786",
  password = "account-deletion-password";
it("says a deletion may still happen when its commit has no clear answer", async () => {
  const user = { id: "ana", email: "ana@dohc.test" };
  const client = {
    query: async (sql: string) => {
      // As when the commit outlasts the client's limit: it can still land, and nothing sent after it answers.
      if (sql === "COMMIT" || sql === "ROLLBACK") throw new Error("Query read timeout");
      return { rows: sql.startsWith("SELECT email") ? [{ email: user.email }] : [] };
    },
    release: () => undefined,
  };
  const operations: string[] = [];
  const deletion = createAccountDeletion({
    pool: { connect: async () => client } as unknown as Pool,
    secret,
    serverOrigin: baseURL,
    relayUrl: "http://relay.test",
    fetch: async (_url, init) => {
      operations.push((JSON.parse(String(init?.body)) as { operation: string }).operation);
      return Response.json({
        workspaceIds: [],
        workspaceCount: 0,
        ownedShareCount: 0,
        heldGrantCount: 0,
        storedBytes: 0,
      });
    },
  });
  const { previewToken } = await deletion.preview(user);
  await expect(
    deletion.delete(user, String(previewToken), async () => undefined),
  ).rejects.toMatchObject({ statusCode: 503, body: { code: "DELETION_UNCONFIRMED" } });
  expect(operations).not.toContain("purge");
});
it("counts a resumed deletion only once and discards connections after failed cleanup", async () => {
  const released: boolean[] = [];
  let counted = 0;
  let remaining = 1;
  const client = {
    query: async (sql: string) => {
      if (released.length === 0 && (sql === "ROLLBACK" || sql.startsWith("DELETE")))
        throw new Error("connection lost");
      if (sql.startsWith('DELETE FROM "user"')) {
        const rowCount = remaining;
        remaining = 0;
        return { rowCount };
      }
      return { rows: [] };
    },
    release: (discard = false) => released.push(discard),
  };
  const deletion = createAccountDeletion({
    pool: {
      connect: async () => client,
      query: async () => ({ rows: [{ user_id: "ana", email: "ana@dohc.test" }] }),
    } as unknown as Pool,
    secret,
    serverOrigin: baseURL,
    relayUrl: "http://relay.test",
    fetch: async () => Response.json({ finished: true }),
    onDeleted: () => counted++,
  });
  await deletion.resume();
  // Two workers may have already read the same job.
  await deletion.resume();
  await deletion.resume();
  expect({ released, counted }).toEqual({ released: [true, false, false], counted: 1 });
});

const postgresReady = await postgresReachable(connectionString);
describe.skipIf(!postgresReady)("account deletion against Postgres", () => {
  const schema = "account_deletion_" + randomUUID().replaceAll("-", "");
  let pool: Pool,
    admin: Client,
    fixtureNumber = 0;
  beforeAll(async () => {
    admin = new Client({ connectionString });
    await admin.connect();
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({ connectionString, options: "-c search_path=" + schema });
    for (const name of [
      "0001_better_auth.sql",
      "0004_account_deletion.sql",
      "0007_session_client_kind.sql",
    ])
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
  afterEach(async () => {
    await pool.query('DELETE FROM "user"');
    await pool.query("DELETE FROM account_deletion_jobs");
    await pool.query('DELETE FROM "verification"');
    await pool.query('DELETE FROM "deviceCode"');
    await pool.query('DELETE FROM "organization"');
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin?.end();
  });
  async function fixture() {
    let scope = {
      workspaceIds: ["owned-workspace"],
      workspaceCount: 1,
      ownedShareCount: 2,
      heldGrantCount: 3,
      storedBytes: 123,
    };
    let relayAvailable = true,
      finished = false,
      purgeCalls = 0;
    const deletion = createAccountDeletion({
      pool,
      secret,
      serverOrigin: baseURL,
      relayUrl: "http://relay.test",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { operation: string };
        if (body.operation === "preview") {
          return Response.json(scope);
        }
        if (!relayAvailable) throw Error("relay unavailable");
        purgeCalls++;
        finished = true;
        return Response.json({ finished: true });
      },
    });
    const sent: string[] = [];
    const auth = createWorkspaceAuth({
      pool,
      secret,
      baseURL,
      sendEmail: async (message) => {
        sent.push(message.text);
      },
      accountDeletion: deletion,
      magicLink: true,
    });
    const email = randomUUID() + "@dohc.test",
      clientIp = "192.0.2." + ++fixtureNumber;
    const account = await auth.api.signUpEmail({ body: { email, password, name: "Delete me" } });
    const userId = account.user.id,
      token = account.token!;
    const post = (path: string, body: unknown = {}, credential = token) =>
      auth.handler(
        new Request(baseURL + "/api/auth" + path, {
          method: "POST",
          headers: {
            authorization: "Bearer " + credential,
            "content-type": "application/json",
            [CLIENT_IP_HEADER]: clientIp,
          },
          body: JSON.stringify(body),
        }),
      );
    const claim = (userCode: string) =>
      auth.handler(
        new Request(baseURL + "/api/auth/device?user_code=" + encodeURIComponent(userCode), {
          headers: { authorization: "Bearer " + token, [CLIENT_IP_HEADER]: clientIp },
        }),
      );
    const preview = async () => {
      const response = await post("/account/deletion-preview");
      expect(response.status).toBe(200);
      return (await response.json()) as {
        previewToken: string;
        email: string;
        serverOrigin: string;
        workspaceIds: string[];
      };
    };
    return {
      deletion,
      auth,
      post,
      claim,
      preview,
      userId,
      email,
      token,
      sent,
      get finished() {
        return finished;
      },
      get purgeCalls() {
        return purgeCalls;
      },
      changeScope() {
        scope = { ...scope, ownedShareCount: 4 };
      },
      disconnectRelay() {
        relayAvailable = false;
      },
      connectRelay() {
        relayAvailable = true;
      },
    };
  }
  it("previews the exact account and refuses link or app credentials", async () => {
    const f = await fixture();
    expect(await f.preview()).toMatchObject({
      email: f.email,
      serverOrigin: baseURL,
      workspaceIds: ["owned-workspace"],
      workspaceCount: 1,
      ownedShareCount: 2,
      heldGrantCount: 3,
      storedBytes: 123,
      passwordRequired: true,
    });
    expect((await f.post("/account/deletion-preview", {}, "LinkCapability proof")).status).toBe(
      401,
    );
    expect((await f.post("/account/delete", { previewToken: "proof" }, "app-proof")).status).toBe(
      401,
    );
  });

  it("requires the password for a session minted through approval by an old session", async () => {
    const f = await fixture();
    await pool.query(`UPDATE "session" SET "createdAt"=now()-interval '1 day' WHERE "userId"=$1`, [
      f.userId,
    ]);
    const device = await f.auth.api.deviceCode({ body: { client_id: "dohc-desktop" } });
    expect((await f.claim(device.user_code)).status).toBe(200);
    expect((await f.post("/device/approve", { userCode: device.user_code })).status).toBe(200);
    const token = await f.auth.api.deviceToken({
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: "dohc-desktop",
      },
    });
    const previewResponse = await f.post("/account/deletion-preview", {}, token.access_token);
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()) as { previewToken: string };
    for (const suppliedPassword of [undefined, "wrong-password"])
      expect(
        (
          await f.post(
            "/account/delete",
            { ...preview, password: suppliedPassword },
            token.access_token,
          )
        ).status,
      ).toBe(400);
    expect((await pool.query("SELECT * FROM account_deletion_jobs")).rows).toHaveLength(0);
    expect(f.purgeCalls).toBe(0);
    expect(
      (await f.post("/account/delete", { ...preview, password }, token.access_token)).status,
    ).toBe(200);
    expect(f.finished).toBe(true);
  });
  it("rate limits wrong passwords through Better Auth's sign-in attempt rule", async () => {
    const f = await fixture(),
      preview = await f.preview();
    for (let attempt = 0; attempt < 10; attempt++)
      expect(
        (await f.post("/account/delete", { ...preview, password: "wrong-password" })).status,
      ).toBe(400);
    const limited = await f.post("/account/delete", { ...preview, password });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("x-retry-after")).toBeTruthy();
    expect((await pool.query("SELECT * FROM account_deletion_jobs")).rows).toHaveLength(0);
    expect(f.purgeCalls).toBe(0);
  });
  it("refuses changed, expired, account-mismatched and tampered previews", async () => {
    const f = await fixture(),
      preview = await f.preview();
    f.changeScope();
    expect((await f.post("/account/delete", { ...preview, password })).status).toBe(409);
    const current = await f.preview();
    for (const previewToken of [
      current.previewToken + "x",
      mintDeletionPreviewToken(accountDeletionPreviewKey(secret), "another-account", {
        email: f.email,
        serverOrigin: baseURL,
        workspaceIds: ["owned-workspace"],
        workspaceCount: 1,
        ownedShareCount: 4,
        heldGrantCount: 3,
        storedBytes: 123,
      }),
      mintDeletionPreviewToken(
        accountDeletionPreviewKey(secret),
        f.userId,
        {
          email: f.email,
          serverOrigin: baseURL,
          workspaceIds: ["owned-workspace"],
          workspaceCount: 1,
          ownedShareCount: 4,
          heldGrantCount: 3,
          storedBytes: 123,
        },
        Date.now() - 10 * 60_000,
      ),
    ])
      expect((await f.post("/account/delete", { previewToken, password })).status).toBe(409);
    expect(f.purgeCalls).toBe(0);
  });
  it("fences sessions, sign-in, password reset and device approval before relay completion, then resumes", async () => {
    const f = await fixture(),
      preview = await f.preview();
    await pool.query(
      `INSERT INTO "deviceCode" (id,"deviceCode","userCode","userId","expiresAt",status) VALUES($1,$1,$1,$2,now()+interval '10 minutes','approved')`,
      ["approved-device", f.userId],
    );
    // An emailed sign-in link asked for before deletion, by any spelling of the address.
    expect((await f.post("/sign-in/magic-link", { email: f.email.toUpperCase() })).status).toBe(
      200,
    );
    const device = await f.post("/device/code", { client_id: "dohc-desktop" });
    const codes = (await device.json()) as { user_code: string };
    expect(device.status).toBe(200);
    expect((await f.claim(codes.user_code)).status).toBe(200);
    f.disconnectRelay();
    const response = await f.post("/account/delete", { ...preview, password });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ finished: false, pending: true });
    expect((await pool.query('SELECT * FROM "user" WHERE id=$1', [f.userId])).rows).toHaveLength(1);
    expect(
      (await pool.query('SELECT * FROM "session" WHERE "userId"=$1', [f.userId])).rows,
    ).toHaveLength(0);
    expect(
      (await pool.query('SELECT * FROM "deviceCode" WHERE "userId"=$1', [f.userId])).rows,
    ).toHaveLength(0);
    expect(
      (await f.post("/sign-in/email", { email: f.email, password }, "invalid")).status,
    ).toBeGreaterThanOrEqual(400);
    const session = await f.auth.handler(
      new Request(baseURL + "/api/auth/get-session", {
        headers: { authorization: "Bearer " + f.token },
      }),
    );
    expect(await session.json()).toBeNull();
    const messages = f.sent.length;
    await f.post("/request-password-reset", { email: f.email });
    expect(f.sent).toHaveLength(messages);
    expect(
      (await f.post("/device/approve", { userCode: codes.user_code })).status,
    ).toBeGreaterThanOrEqual(400);
    // A link asked for while deletion waits can't sign in.
    await f.post("/sign-in/magic-link", { email: f.email });
    const link = new URL(/https?:\/\/\S+/.exec(f.sent.at(-1)!)![0]);
    const opened = await f.auth.handler(
      new Request(
        baseURL +
          "/api/auth/magic-link/verify?" +
          new URLSearchParams({
            token: link.searchParams.get("token")!,
            callbackURL: "/account",
          }),
      ),
    );
    expect(opened.headers.getSetCookie().join()).not.toContain("session_token=");
    expect(
      (await pool.query('SELECT * FROM "session" WHERE "userId"=$1', [f.userId])).rows,
    ).toHaveLength(0);
    await expect(
      pool.query(
        `INSERT INTO "session" (id,token,"expiresAt","createdAt","updatedAt","userId","clientKind") VALUES('raced-session','raced-token',now()+interval '1 day',now(),now(),$1,'desktop')`,
        [f.userId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    f.connectRelay();
    await f.deletion.resume();
    expect(f.finished).toBe(true);
    for (const table of [
      "user",
      "session",
      "account",
      "verification",
      "invitation",
      "deviceCode",
      "account_deletion_jobs",
    ]) {
      const rows = (await pool.query('SELECT * FROM "' + table + '"')).rows;
      expect(JSON.stringify(rows)).not.toContain(f.userId);
      expect(JSON.stringify(rows).toLowerCase()).not.toContain(f.email);
    }
  });
  it("removes organizations left with no members and keeps organizations with another member", async () => {
    const f = await fixture(),
      preview = await f.preview();
    const other = await f.auth.api.signUpEmail({
      body: { email: "other@example.test", password, name: "Other" },
    });
    await pool.query(
      'INSERT INTO "organization"(id,name,slug,"createdAt",logo,metadata) VALUES($1,$2,$1,now(),$2,$2),($3,$3,$3,now(),NULL,NULL)',
      ["only-deleted", f.email, "shared"],
    );
    await pool.query(
      `INSERT INTO "member"(id,"organizationId","userId",role,"createdAt") VALUES('one','only-deleted',$1,'owner',now()),('two','shared',$1,'owner',now()),('three','shared',$2,'member',now())`,
      [f.userId, other.user.id],
    );
    expect((await f.post("/account/delete", { ...preview, password })).status).toBe(200);
    expect((await pool.query('SELECT id FROM "organization" ORDER BY id')).rows).toEqual([
      { id: "shared" },
    ]);
  });
});
