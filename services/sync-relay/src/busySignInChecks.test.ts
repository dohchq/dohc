import { afterEach, beforeEach, expect, it } from "vitest";
import { UnauthorizedError, type SessionKind } from "@dohc/workspace-auth/session";
import { relayError } from "./errors";
import {
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  RELAY_EXCHANGE_KEY,
  request,
  SHARE_WEB_ORIGIN,
  testHandler,
  testStorage,
} from "./testing";

// When the account database can't check a sign-in now, each route says the server is busy. None of them calls the
// person signed out, the thing they asked for missing, or the server broken.

const WORKSPACE = "workspace";
let actorChecks = Infinity,
  sessionChecks = Infinity;
beforeEach(() => {
  actorChecks = sessionChecks = Infinity;
});
afterEach(closeTestStorages);

function caller(headers: Headers): { userId: string; clientKind: SessionKind } {
  const match = /^(?:Bearer (user|phone)|session=(browser)):(\w+)$/u.exec(
    headers.get("authorization") ?? headers.get("cookie") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  const clientKind = match[1] === "user" ? "desktop" : match[1] === "phone" ? "phone" : "browser";
  return { userId: match[3]!, clientKind };
}

async function fixture() {
  const session = async ({ headers }: Request) => {
    if (sessionChecks-- <= 0) throw relayError("server_busy");
    return { ...caller(headers), sessionId: "sign-in", expiresAtMs: 8e12 };
  };
  const storage = await testStorage();
  const handler = testHandler(storage, {
    resolveActor: async ({ headers }, workspaceId) => {
      if (actorChecks-- <= 0) throw relayError("server_busy");
      return { userId: caller(headers).userId, workspaceId };
    },
    resolveAccountSession: session,
    resolvePhoneCapableAccountSession: session,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 30_000,
      maxPendingRequests: 4,
      maxRequestBytes: 16_384,
      maxResponseBytes: 16_384,
      timeoutMs: 1_000,
    },
  });
  await claimWorkspace(handler, "ana", WORKSPACE);
  const shared = await json(
    await handler(
      request(
        "ana",
        `/sync/${WORKSPACE}/shares`,
        jsonBody({ recipientEmail: "ben@dohc.test", paths: ["docs"], access: "edit" }),
      ),
    ),
  );
  return { handler, grantId: String(shared.grantId) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A request as share-web forwards it from the account's browser. */
const fromBrowser = (path: string, init: RequestInit) =>
  request(null, path, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      cookie: "session=browser:ana",
      origin: SHARE_WEB_ORIGIN,
      "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
    },
  });

async function expectBusy(response: Response) {
  expect([response.status, response.headers.get("retry-after")]).toEqual([503, "2"]);
  expect(await json(response)).toMatchObject({ code: "server_busy" });
}

it.each<[string, (f: Fixture) => Request]>([
  ["a signed-in route", () => request("ana", `/sync/${WORKSPACE}/log?since=0`)],
  [
    "a browser's live session",
    ({ grantId }) => fromBrowser("/sync/live/named-sessions", jsonBody({ grantId })),
  ],
  [
    "a phone's operation",
    () =>
      request(null, `/sync/${WORKSPACE}/ops/readDocument`, {
        ...jsonBody({ path: "docs/a.md" }),
        headers: { "content-type": "application/json", authorization: "Bearer phone:ana" },
      }),
  ],
])("says the server is busy for %s", async (_, asked) => {
  const f = await fixture();
  actorChecks = sessionChecks = 0;
  await expectBusy(await f.handler(asked(f)));
});
