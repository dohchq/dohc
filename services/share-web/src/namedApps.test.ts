import { getCookies } from "better-auth/cookies";
import { expect, it } from "vitest";
import { createNamedAppsClient, NAMED_APPS_API } from "./namedApps";

const origin = "https://share.example.test";
const exchangeKey = "named-apps-exchange-key-of-32-characters";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;

function client(answer: () => Response | Promise<Response>) {
  const sent: Request[] = [];
  const handle = createNamedAppsClient({
    relayUrl: "http://relay.internal",
    publicOrigin: origin,
    exchangeKey,
    limits: {
      maxPendingRequests: 2,
      maxRequestBytes: 4096,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
    fetchRelay: async (request) => {
      sent.push(request);
      return answer();
    },
  });
  const call = async (
    input: unknown,
    headers: Record<string, string | null> = {},
    path = NAMED_APPS_API,
  ) => {
    const all = new Headers({
      host: "share.example.test",
      origin,
      cookie: `${cookieName}=session; other=ignored`,
      "content-type": "application/json",
    });
    for (const [k, v] of Object.entries(headers)) {
      if (v === null) all.delete(k);
      else all.set(k, v);
    }
    const response = await handle(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers: all,
        body: JSON.stringify(input),
      }),
    );
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  return { sent, call };
}

it("forwards grantId and workspaceId requests with the account cookie alone", async () => {
  const f = client(() => Response.json({ ok: true, workspaceId: "ws-1", apps: [] }));
  expect(await f.call({ workspaceId: "ws-1" })).toEqual({
    status: 200,
    json: { ok: true, workspaceId: "ws-1", apps: [] },
  });
  expect(await f.call({ grantId: "g-1" })).toEqual({
    status: 200,
    json: { ok: true, workspaceId: "ws-1", apps: [] },
  });
  expect(f.sent[0]!.url).toBe("http://relay.internal/sync/live/named-apps");
  expect(f.sent[0]!.headers.get("cookie")).toBe(`${cookieName}=session`);
});

it("refuses cross-site, wrong-origin, signed-out, and malformed requests before calling relay", async () => {
  const f = client(() => Response.json({ ok: true, workspaceId: "ws-1", apps: [] }));
  for (const [label, input, headers, path] of [
    ["wrong origin", { workspaceId: "ws-1" }, { origin: "https://evil.test" }, NAMED_APPS_API],
    ["cross-site", { workspaceId: "ws-1" }, { "sec-fetch-site": "cross-site" }, NAMED_APPS_API],
    ["query string", { workspaceId: "ws-1" }, {}, `${NAMED_APPS_API}?x=1`],
    ["both keys", { workspaceId: "ws-1", grantId: "g-1" }, {}, NAMED_APPS_API],
    ["empty object", {}, {}, NAMED_APPS_API],
  ] as const) {
    expect((await f.call(input, headers, path)).status, label).toBe(404);
  }
  expect(await f.call({ workspaceId: "ws-1" }, { cookie: "other=1" })).toEqual({
    status: 401,
    json: { ok: false, error: "signed out", code: "signed_out" },
  });
  expect(f.sent).toEqual([]);
});

it("refuses malformed app entries or unopenable /s/apps/ URLs from the relay", async () => {
  for (const url of ["https://evil.test/phish", `/s/apps/ws%3A1/${"a".repeat(64)}`]) {
    const f = client(() =>
      Response.json({
        ok: true,
        workspaceId: "ws-1",
        apps: [
          {
            publicationId: "a".repeat(64),
            name: "Bad",
            kind: "workspace",
            authorName: null,
            url,
          },
        ],
      }),
    );
    expect((await f.call({ workspaceId: "ws-1" })).status, url).toBe(404);
  }
});
