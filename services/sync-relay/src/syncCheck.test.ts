// tools/self-host/sync-check.mjs against the real relay handler, with stand-ins for the account service and the monitor.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { serveFetchHandler } from "@dohc/service-http";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { defaultTimes, runCheck, signIn, signOut } from "../../../tools/self-host/sync-check.mjs";
import { relayApiVersionRefusal, relayApiVersionsFor } from "./apiVersion";
import type { SyncRelayHandler } from "./server";
import {
  closeTestStorages,
  countRows,
  storagePath,
  tempRoot,
  testHandler,
  testStorage,
} from "./testing";

const times = {
  ...defaultTimes,
  request: 2_000,
  run: 5_000,
  park: 50,
  hold: 1_000,
  late: 500,
  ping: 500,
};
const email = "check@example.org";

type Refusal = (request: Request, url: URL) => Response | Promise<Response> | undefined;

async function serve(handler: (request: Request) => Promise<Response>) {
  const refused = () => Response.json({ ok: false }, { status: 500 });
  const server = serveFetchHandler({
    handler,
    maxBodyBytes: () => 1024 * 1024,
    oversized: refused,
    failure: refused,
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let file: string,
  server: string,
  relay: SyncRelayHandler,
  dbPath: string,
  /** What the server answers in place of its own answer. */
  refuse: Refusal,
  /** User ID by token. A token leaves when its sign-in ends. */
  signedIn: Map<string, string>,
  approvedAs: string[],
  pings: { path: string; body: string }[],
  said: string[];

const run = () => runCheck(file, { times, say: (line: string) => said.push(line) });
const host = (answers: string[]) => ({
  say: (line: string) => said.push(line),
  ask: async () => answers.shift() ?? "",
  sleep: async () => {},
});

beforeEach(async () => {
  file = join(await tempRoot("sync-check"), "state.json");
  refuse = () => undefined;
  signedIn = new Map();
  approvedAs = ["check", "check"];
  pings = [];
  said = [];
  const storage = await testStorage();
  dbPath = storagePath(storage);
  const tokenOf = (request: Request) =>
    request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
  relay = testHandler(storage, {
    nowMs: Date.now,
    resolveActor: (request, workspaceId) => {
      const userId = signedIn.get(tokenOf(request));
      if (!userId) throw new UnauthorizedError();
      return { userId, workspaceId };
    },
    resolvePhoneCapableAccountSession: async (request) => {
      const token = tokenOf(request),
        userId = signedIn.get(token);
      if (!userId) throw new UnauthorizedError();
      return {
        userId,
        sessionId: token,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        clientKind: "desktop",
      };
    },
  });
  server = await serve(async (request) => {
    const url = new URL(request.url),
      token = tokenOf(request);
    const refusal = refuse(request, url);
    if (refusal) return refusal;
    if (url.pathname.startsWith("/sync/"))
      // A self-hosted relay serves version 2 and later. A request that names none is version 1.
      return relayApiVersionRefusal(request.headers, relayApiVersionsFor(request, 2))
        ? Response.json({ code: "api_version_too_old" }, { status: 400 })
        : relay(request);
    switch (url.pathname) {
      case "/api/auth/device/code":
        return Response.json({ device_code: "d", user_code: "ABCD", expires_in: 60, interval: 1 });
      case "/api/auth/device/token": {
        const next = `token-${signedIn.size + 1}`;
        signedIn.set(next, approvedAs.shift()!);
        return Response.json({ access_token: next });
      }
      case "/api/auth/get-session":
        return Response.json(
          signedIn.has(token)
            ? { user: { id: signedIn.get(token), email }, session: { id: token } }
            : null,
        );
      case "/api/auth/sign-out":
        signedIn.delete(token);
        return Response.json({ success: true });
    }
    return new Response(null, { status: 404 });
  });
  const monitor = await serve(async (request) => {
    pings.push({ path: new URL(request.url).pathname, body: await request.text() });
    return new Response("OK");
  });
  await signIn(file, server, host([`${monitor}/secret-id`, email]));
});
afterEach(closeTestStorages);

const down =
  (path: RegExp, status = 502): Refusal =>
  (_request, url) =>
    path.test(url.pathname) ? new Response("Bad gateway", { status }) : undefined;

it("tells the monitor when a second device received the edit", async () => {
  expect(await run()).toBe(true);
  expect(await run()).toBe(true);
  expect(countRows(dbPath, "sync_relay_log")).toBe(2);
  expect(pings.map(({ path }) => path)).toEqual(["/secret-id", "/secret-id"]);
  expect(pings[0]!.body).toMatch(/^Edits arrive on /u);
});

it("stays quiet for two failed checks, reports the third, and clears after recovery", async () => {
  refuse = down(/^\/sync\//u);
  expect([await run(), await run()]).toEqual([false, false]);
  expect(pings).toEqual([]);
  expect(await run()).toBe(false);
  expect(pings.map(({ path }) => path)).toEqual(["/secret-id/fail"]);
  expect(pings[0]!.body).toMatch(
    /The sync service could not read edits \(status 502\)\.\nFailing since \S+, 3 checks in a row\.\nCheck first: the sync-relay service/u,
  );
  refuse = () => undefined;
  expect(await run()).toBe(true);
  expect(pings.at(-1)!.path).toBe("/secret-id");
  refuse = down(/^\/sync\//u);
  await run();
  expect(pings).toHaveLength(2);
});

it.each<[string, Refusal, RegExp]>([
  [
    "a stopped account service",
    down(/^\/api\/auth\//u),
    /account service .*\n.*\nCheck first: the workspace-api/u,
  ],
  [
    "a sync service that hangs",
    (_request, url) =>
      url.pathname.startsWith("/sync/")
        ? sleep(2_500).then(() => new Response(null, { status: 500 }))
        : undefined,
    /The sync service did not answer \(no answer in time\).*\n.*\nCheck first: the sync-relay/u,
  ],
  [
    "a full disk",
    (request) =>
      request.method === "POST"
        ? Response.json({ ok: false, error: "service unavailable" }, { status: 503 })
        : undefined,
    /could not save an edit \(status 503\).*\n.*\nCheck first: the sync-relay service and its log, then free disk/u,
  ],
  [
    "a server that Cloudflare cannot reach",
    down(/./u, 522),
    /Cloudflare could not reach .*\n.*\nCheck first: that the server is on/u,
  ],
  [
    "a version the server no longer serves",
    (_request, url) =>
      url.pathname.startsWith("/sync/")
        ? Response.json({ ok: false, code: "api_version_too_old" }, { status: 400 })
        : undefined,
    /Check first: for a newer sync-check\.mjs/u,
  ],
  [
    "a slow save",
    (request) => (request.method === "POST" ? sleep(600).then(() => relay(request)) : undefined),
    /took 1 seconds to save an edit/u,
  ],
  [
    "a waiting device that is told late",
    (_request, url) =>
      url.searchParams.has("hold")
        ? sleep(800).then(() => Response.json({ ok: true, ops: [], nextCursor: 0, hasMore: true }))
        : undefined,
    /took 1 seconds to reach a waiting device/u,
  ],
  [
    "a server that will not keep a device waiting",
    (_request, url) =>
      url.searchParams.has("hold")
        ? Response.json({ ok: true, ops: [], nextCursor: 0, hasMore: false })
        : undefined,
    /did not tell a waiting device/u,
  ],
  [
    "an edit that a second device cannot read",
    (_request, url) =>
      url.searchParams.has("limit")
        ? Response.json({ ok: true, ops: [], nextCursor: 0, hasMore: false })
        : undefined,
    /second device cannot read it/u,
  ],
])("names %s", async (_name, refusal, words) => {
  refuse = refusal;
  expect(await run()).toBe(false);
  expect(said.at(-1)).toMatch(words);
});

it.each([0, 1])("names an ended sign-in of device %i", async (index) => {
  signedIn.delete(`token-${index + 1}`);
  expect(await run()).toBe(false);
  expect(said.at(-1)).toMatch(/sign-in has ended.*\n.*\nCheck first: whether someone ended/u);
});

it("keeps its place when a long catch-up is cut short", async () => {
  for (let runs = 0; runs < 3; runs++) await run();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), since: 0 }));
  let pages = 0;
  refuse = (request, url) => {
    if (!url.searchParams.has("limit")) return undefined;
    if (++pages > 1) return new Response(null, { status: 503 });
    url.searchParams.set("limit", "1");
    return relay(new Request(url, request));
  };
  expect(await run()).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8")).since).toBeGreaterThan(0);
});

it("keeps its sign-ins and the monitor's address out of everything it prints", async () => {
  await run();
  refuse = down(/./u);
  for (let failed = 0; failed < 3; failed++) await run();
  for (const secret of ["token-1", "token-2", "secret-id"])
    expect([...said, ...pings.map(({ body }) => body)].join("\n")).not.toContain(secret);
});

it("ends both sign-ins, and keeps the file until both have ended", async () => {
  refuse = down(/sign-out$/u);
  await expect(signOut(file, host([]))).rejects.toThrow(/status 502/u);
  expect(existsSync(file)).toBe(true);
  refuse = () => undefined;
  await signOut(file, host([]));
  expect([signedIn.size, existsSync(file)]).toEqual([0, false]);
});

it("refuses an account that isn't confirmed, differs between devices, or has its own work", async () => {
  const home = JSON.parse(readFileSync(file, "utf8")).home as string;
  expect(home).toMatch(/^check-/u);
  const other = `${file}.other`,
    ping = "http://127.0.0.1:9/id";
  signedIn.clear();
  approvedAs = ["check", "check", "check", "owner", "owner", "owner"];
  await expect(signIn(other, server, host([ping, "owner@example.org"]))).rejects.toThrow(
    /Stopped/u,
  );
  await expect(signIn(other, server, host([ping, email]))).rejects.toThrow(/same test account/u);
  await fetch(`${server}/sync/workspaces`, {
    method: "POST",
    headers: {
      authorization: "Bearer own",
      "content-type": "application/json",
      "x-dohc-api-version": "5",
    },
    body: JSON.stringify({ workspaceId: (signedIn.set("own", "owner"), "my-work") }),
  });
  await expect(signIn(other, server, host([ping, email]))).rejects.toThrow(/has work of its own/u);
  approvedAs = ["friend", "friend"];
  refuse = (_request, url) =>
    url.pathname === "/sync/shares"
      ? Response.json({ ok: true, received: [{}], removed: [] })
      : undefined;
  await expect(signIn(other, server, host([ping, email]))).rejects.toThrow(/shared with it/u);
  approvedAs = ["friend", "friend"];
  refuse = (_request, url) =>
    url.pathname === "/sync/shares"
      ? Response.json({ ok: true, received: [], removed: ["gone"], nextCursor: "more" })
      : undefined;
  await expect(signIn(other, server, host([ping, email]))).rejects.toThrow(/shared with it/u);
  expect([[...signedIn.keys()], existsSync(other)]).toEqual([["own"], false]);
});
