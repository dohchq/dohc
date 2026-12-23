import { randomUUID } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import { join } from "node:path";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
const BURST = 100;

describe.skipIf(!pgAvailable || loopbackListenDenied)(
  "one account's burst",
  {
    // Each case starts a relay process.
    timeout: 60_000,
  },
  () => {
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
      const running = await spawnRunningRelay(
        join(await tempRoot("fair-sign-in"), "relay.sqlite"),
        {
          SYNC_RELAY_TEST_AUTH: undefined,
          POSTGRES_URL: url.href,
          BETTER_AUTH_SECRET: "x".repeat(32),
        },
      );
      const agent = new Agent({ keepAlive: true, maxSockets: Infinity });
      /** `takenIn` is called once the relay has this request: Node answers "continue" as it hands the request over. */
      const call = (bearer: string, path: string, body?: unknown, takenIn?: () => void) =>
        new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
          const data = body === undefined ? undefined : JSON.stringify(body);
          const request = httpRequest(
            `${running.baseUrl}${path}`,
            {
              agent,
              method: data === undefined ? "GET" : "POST",
              headers: {
                authorization: `Bearer ${bearer}`,
                expect: "100-continue",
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
          request.on("continue", () => {
            request.end(data);
            takenIn?.();
          });
        });
      return { ...running, call };
    }

    /**
     * Sends B's ordinary requests once the whole burst is waiting on a sign-in check. Returns each answer with how
     * many of the burst's requests were answered before it: nearly all, if B had to wait behind the burst. Returns
     * the burst's own answers too.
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
      const flood: Promise<number>[] = [];
      const answers: Promise<{ name: string; status: number; waitedFor: number }>[] = [];
      try {
        const path = `/sync/${burst.workspace}/log?since=0`;
        await Promise.all(
          Array.from(
            { length: BURST },
            () =>
              new Promise<void>((takenIn) =>
                flood.push(
                  call(burst.bearer(), path, undefined, takenIn).then(({ status }) => {
                    if (status !== 503) answered++;
                    return status;
                  }),
                ),
              ),
          ),
        );
        await vi.waitFor(
          async () => {
            const held = await admin.query(
              "select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'",
              [database],
            );
            expect(held.rowCount).toBeGreaterThanOrEqual(6);
          },
          { timeout: 10_000, interval: 20 },
        );
        const folder = {
          originSeq: 0,
          opKind: "createDir",
          payload: { path: "folder" },
          recordedAtMs: Date.now(),
        };
        const ordinary: Record<string, [path: string, body?: unknown]> = {
          "sign-in check": ["/sync/account/sessions"],
          "log read": [`/sync/${workspace}/log?since=0`],
          "log write": [`/sync/${workspace}/log`, { originId: "device-b", ops: [folder] }],
          lists: [`/sync/${workspace}/datasets`],
        };
        await Promise.all(
          Object.entries(ordinary).map(
            ([name, [to, body]]) =>
              new Promise<void>((takenIn) =>
                answers.push(
                  call(b, to, body, takenIn).then(({ status }) => ({
                    name,
                    status,
                    waitedFor: answered,
                  })),
                ),
              ),
          ),
        );
      } finally {
        // Ending the connection releases the lock, so a failure here can't hang the next case.
        await lock.end();
      }
      return { b: await Promise.all(answers), burst: await Promise.all(flood) };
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
      const answers = await during(server, burst, b, workspace);
      for (const answer of answers.b) {
        expect(answer).toMatchObject({ status: 200 });
        expect(answer.waitedFor, answer.name).toBeLessThan(BURST / 2);
      }
      // The burst waits its turn. None of it is refused.
      expect(new Set(answers.burst)).toEqual(new Set([200]));
    });

    it("of made-up sign-ins leaves a real account alone, even on a sign-in this relay has never seen", async () => {
      const server = await relay();
      const [first, unseen] = (await account(2)) as [string, string];
      const workspace = `home-${token()}`;
      expect(
        (await server.call(first, "/sync/workspaces", { workspaceId: workspace })).status,
      ).toBe(200);
      const answers = await during(server, { bearer: token, workspace }, unseen, workspace);
      for (const answer of answers.b) {
        expect(answer).toMatchObject({ status: 200 });
        expect(answer.waitedFor, answer.name).toBeLessThan(BURST / 2);
      }
      // Each made-up sign-in was either checked and refused, or told the server is busy.
      expect(new Set(answers.burst)).toEqual(new Set([401, 503]));
    });
  },
);
