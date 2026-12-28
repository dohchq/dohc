import { getCookies } from "better-auth/cookies";
import { expect, it } from "vitest";
import { createNamedCollectionsClient } from "./namedCollections";

const origin = "https://share.example.test",
  exchangeKey = "named-collections-exchange-key-of-32-characters";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const body = { grantId: "grant", operation: "collectionRecords", args: { datasetId: "d" } };

function client(answer: () => Response | Promise<Response>) {
  const sent: Request[] = [];
  const handle = createNamedCollectionsClient({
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
    input: unknown = body,
    headers: Record<string, string | null> = {},
    path = "/api/named/collections",
  ) => {
    const all = new Headers({
      host: "share.example.test",
      origin,
      cookie: `${cookieName}=session; other=ignored`,
      "content-type": "application/json",
    });
    for (const [name, value] of Object.entries(headers))
      if (value === null) all.delete(name);
      else all.set(name, value);
    const response = await handle(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers: all,
        body: JSON.stringify(input),
      }),
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  return { sent, call };
}

it("forwards the account sign-in alone and passes the relay's answer back", async () => {
  const f = client(() => Response.json({ ok: true, result: { rows: [], nextCursor: null } }));
  expect(await f.call()).toEqual({
    status: 200,
    json: { ok: true, result: { rows: [], nextCursor: null } },
  });
  const [sent] = f.sent;
  expect(sent!.url).toBe("http://relay.internal/sync/live/named-collections");
  expect(Object.fromEntries(sent!.headers)).toEqual({
    cookie: `${cookieName}=session`,
    origin,
    "x-dohc-relay-exchange-key": exchangeKey,
    "content-type": "application/json",
  });
  expect(await sent!.json()).toEqual(body);

  // Supports workspaceId (owner) as well as create, delete, and relation option ops.
  for (const allowed of [
    { workspaceId: "ws-1", operation: "collectionCreate", args: { datasetId: "d" } },
    { grantId: "grant", operation: "collectionDelete", args: { datasetId: "d" } },
    { grantId: "grant", operation: "collectionRelationOptions", args: { datasetId: "d" } },
  ]) {
    expect((await f.call(allowed)).status).toBe(200);
  }
});

it.each([{ workspaceId: "home" }, { grantId: "grant" }])(
  "keeps an interrupted receipt distinct from a legacy refusal for %o",
  async (target) => {
    const request = {
      ...target,
      operation: "collectionSaved",
      args: { datasetId: "d", tableId: "t", idempotencyKey: "key" },
    };
    const headers = { "content-type": "application/json" };
    const replies = [
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("disconnected"));
          },
        }),
        { headers },
      ),
      new Response('{"ok":true,"result":', { headers }),
      new Response("Not JSON"),
      Response.json({ ok: true }),
      Response.json({ ok: true, result: { saved: "no" } }),
      Response.json({ ok: false, code: "not_found" }, { status: 404 }),
      Response.json({ ok: true, result: { saved: false } }),
      Response.json({ ok: true, result: { saved: true } }),
    ];
    const f = client(() => replies.shift()!);
    const results = [];
    while (replies.length) results.push(await f.call(request));
    expect(results.map((r) => r.status)).toEqual([503, 503, 503, 503, 503, 404, 200, 200]);
    expect(results.slice(-2).map((r) => r.json.result.saved)).toEqual([false, true]);
  },
);

it.each([{ workspaceId: "home" }, { grantId: "grant" }])(
  "preserves delete history and hides access failures for %o",
  async (target) => {
    const history = "a".repeat(64);
    const args = {
      datasetId: "list",
      tableId: "table",
      recordId: "record",
      expectedVersion: 1,
      revision: 1,
      revisionSha256: "b".repeat(64),
      history,
      idempotencyKey: "key",
    };
    const deletion = { ...target, operation: "collectionDelete", args };
    const description = { ok: true, result: { history, supportsDeleteHistory: true } };
    const changed = { ok: true, result: { historyChanged: true } };
    const replies = [
      Response.json(description),
      Response.json(changed),
      Response.json({ ok: false, code: "not_found", history }, { status: 404 }),
    ];
    const f = client(() => replies.shift()!);
    expect(
      await f.call({ ...target, operation: "collection", args: { datasetId: "list" } }),
    ).toEqual({ status: 200, json: description });
    expect(await f.call(deletion)).toEqual({ status: 200, json: changed });
    expect(await f.sent[1]!.json()).toEqual(deletion);
    expect(await f.call(deletion)).toEqual(
      await f.call(deletion, { origin: "https://elsewhere.test" }),
    );
    expect(f.sent).toHaveLength(3);
  },
);

it("refuses a request from elsewhere or of another shape before the relay hears of it", async () => {
  const f = client(() => Response.json({ ok: true, result: {} }));
  for (const [reason, input, headers, path] of [
    ["another origin", body, { origin: "https://elsewhere.test" }],
    ["another host", body, { host: "elsewhere.test" }],
    ["cross-site", body, { "sec-fetch-site": "cross-site" }],
    ["not JSON", body, { "content-type": "text/plain" }],
    ["a query", body, {}, "/api/named/collections?x=1"],
    ["an extra field", { ...body, as: "owner" }, {}],
    ["both grantId and workspaceId", { ...body, workspaceId: "ws-1" }, {}],
    ["a custom action", { ...body, operation: "collectionAction" }, {}],
    ["arguments that aren't an object", { ...body, args: [] }, {}],
    ["too large", { ...body, args: { value: "x".repeat(128 * 1024) } }, {}],
  ] as const)
    expect(await f.call(input, headers, path), reason).toMatchObject({ status: 404 });
  expect(await f.call(body, { cookie: "other=1" })).toEqual({
    status: 401,
    json: { ok: false, error: "signed out", code: "signed_out" },
  });
  expect(f.sent).toEqual([]);
});
