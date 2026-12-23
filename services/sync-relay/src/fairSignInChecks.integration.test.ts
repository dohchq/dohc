import { randomUUID } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../../scripts/lib/apply-migrations.mjs";
import { loopbackListenDenied, relayProcessFixture } from "./mainProcessTestSupport";

// The relay runs against a real Postgres, in a throwaway database. Without a reachable
// Postgres these skip, unless DOHC_REQUIRE_POSTGRES=1 makes that a failure.
const POSTGRES_URL = process.env.POSTGRES_URL ?? DEV_POSTGRES_URL;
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

const { tempRoot, spawnRunningRelay } = relayProcessFixture();

/** Session tokens are 32 letters and digits. */
const token = () => randomUUID().replaceAll("-", "");
/** Enough requests that waiting behind them shows, and few enough that one account may have them waiting. */
const BURST = 200;

describe.skipIf(!pgAvailable || loopbackListenDenied)("one account's burst", () => {
  const database = `fair_${token()}`;
  const url = new URL(POSTGRES_URL);
  url.pathname = `/${database}`;
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: POSTGRES_URL });
    await admin.connect();
    await admin.query(`create database ${database}`);
    const accounts = new pg.Client({ connectionString: url.href });
    await accounts.connect();
    await applyMigrations(accounts);
    await accounts.end();
  }, 60_000);

  afterAll(async () => {
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.end();
  }, 60_000);

  /** Adds an account with this many sign-ins, and returns their tokens. */
  async function account(signIns = 1): Promise<string[]> {
    const id = randomUUID();
    const tokens = Array.from({ length: signIns }, token);
    const accounts = new pg.Client({ connectionString: url.href });
    await accounts.connect();
    await accounts.query(
      `insert into "user" (id, name, email, "emailVerified") values ($1, $1, $1 || '@example.test', true)`,
      [id],
    );
    await accounts.query(
      `insert into "session" (id, "expiresAt", token, "updatedAt", "userId", "clientKind")
       select gen_random_uuid()::text, now() + interval '7 days', t, now(), $1, 'desktop' from unnest($2::text[]) t`,
      [id, tokens],
    );
    await accounts.end();
    return tokens;
  }

  async function relay() {
    const running = await spawnRunningRelay(join(await tempRoot("fair-sign-in"), "relay.sqlite"), {
      SYNC_RELAY_TEST_AUTH: undefined,
      POSTGRES_URL: url.href,
      BETTER_AUTH_SECRET: "x".repeat(32),
    });
    const agent = new Agent({ keepAlive: true, maxSockets: Infinity });
    const call = (bearer: string, path: string, body?: unknown, sent?: () => void) =>
      new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body);
        const request = httpRequest(
          `${running.baseUrl}${path}`,
          {
            agent,
            method: data === undefined ? "GET" : "POST",
            headers: {
              authorization: `Bearer ${bearer}`,
              ...(data === undefined ? {} : { "content-type": "application/json" }),
            },
          },
          (response) => {
            response.resume();
            response.on("end", () =>
              resolve({
                status: response.statusCode!,
                retryAfter: response.headers["retry-after"],
              }),
            );
          },
        );
        request.on("error", reject);
        request.end(data, sent);
      });
    return { ...running, call };
  }

  /**
   * Sends B's ordinary requests once the whole burst is waiting on a sign-in check. Returns each answer with how
   * many of the burst's requests were answered before it: nearly all, if B had to wait behind the burst.
   */
  async function during(
    { call }: Awaited<ReturnType<typeof relay>>,
    burst: { bearer: () => string; workspace: string },
    b: string,
    workspace: string,
  ) {
    let answered = 0;
    // No check can finish while this lock is held, so the order below is the order they wait in.
    const lock = new pg.Client({ connectionString: url.href });
    await lock.connect();
    await lock.query('begin; lock table "session" in access exclusive mode');
    const flood: Promise<void>[] = [];
    const path = `/sync/${burst.workspace}/log?since=0`;
    await Promise.all(
      Array.from(
        { length: BURST },
        () =>
          new Promise<void>((sent) =>
            flood.push(
              call(burst.bearer(), path, undefined, sent).then(({ status }) => {
                if (status !== 503) answered++;
              }),
            ),
          ),
      ),
    );
    await setTimeout(300);
    const ordinary = {
      "sign-in check": () => call(b, "/sync/account/sessions"),
      "log read": () => call(b, `/sync/${workspace}/log?since=0`),
      "log write": () =>
        call(b, `/sync/${workspace}/log`, {
          originId: "device-b",
          ops: [
            {
              originSeq: 0,
              opKind: "createDir",
              payload: { path: "folder" },
              recordedAtMs: Date.now(),
            },
          ],
        }),
      lists: () => call(b, `/sync/${workspace}/datasets`),
    };
    const answers = Object.entries(ordinary).map(async ([name, request]) => {
      const { status } = await request();
      return { name, status, waitedFor: answered };
    });
    await setTimeout(300);
    await lock.query("commit");
    await lock.end();
    const settled = await Promise.all(answers);
    await Promise.all(flood);
    return settled;
  }

  it.each([
    { from: "one sign-in", signIns: 1 },
    { from: "forty sign-ins", signIns: 40 },
  ])("from $from leaves another account's requests alone", async ({ signIns }) => {
    const server = await relay();
    const a = await account(signIns);
    const [b] = (await account()) as [string];
    const [theirs, workspace] = [`home-${token()}`, `home-${token()}`];
    for (const [bearer, workspaceId] of [
      [a[0]!, theirs],
      [b, workspace],
    ] as const)
      expect((await server.call(bearer, "/sync/workspaces", { workspaceId })).status).toBe(200);
    let next = 0;
    const burst = { bearer: () => a[next++ % a.length]!, workspace: theirs };
    for (const answer of await during(server, burst, b, workspace)) {
      expect(answer).toMatchObject({ status: 200 });
      expect(answer.waitedFor, answer.name).toBeLessThan(BURST / 2);
    }
  });

  it("of made-up sign-ins leaves a real account alone, even on a sign-in this relay has never seen", async () => {
    const server = await relay();
    const [first, unseen] = (await account(2)) as [string, string];
    const workspace = `home-${token()}`;
    expect((await server.call(first, "/sync/workspaces", { workspaceId: workspace })).status).toBe(
      200,
    );
    for (const answer of await during(server, { bearer: token, workspace }, unseen, workspace)) {
      expect(answer).toMatchObject({ status: 200 });
      expect(answer.waitedFor, answer.name).toBeLessThan(BURST / 2);
    }
  });
});
