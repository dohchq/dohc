import { getCookies } from "better-auth/cookies";
import { newCanvas } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import { createNamedCanvasesClient, NAMED_CANVASES_API } from "./namedCanvases";

const origin = "https://share.example.test";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;
const layout = newCanvas("Trip", "11111111-1111-4111-8111-111111111111");
const answer = {
  ok: true,
  userId: "ana",
  workspaceId: "ws-1",
  cursor: 4,
  epochLogFloor: 0,
  canvases: [{ id: layout.id, title: "Trip", status: "ready" }],
  canvas: {
    layout,
    objectId: "object-1",
    revision: "a".repeat(64),
    hasDrawing: false,
    room: null,
    references: {
      ["A".repeat(43)]: { kind: "app", name: "orders", url: `/s/apps/ws-1/${"b".repeat(64)}` },
    },
  },
};

function client(relayAnswer: () => Response) {
  const sent: Request[] = [];
  const handle = createNamedCanvasesClient({
    relayUrl: "http://relay.internal",
    publicOrigin: origin,
    exchangeKey: "named-canvases-exchange-key-of-32-chars",
    limits: {
      maxPendingRequests: 2,
      maxRequestBytes: 4096,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
    fetchRelay: async (request) => {
      sent.push(request);
      return relayAnswer();
    },
  });
  const call = async (headers: Record<string, string> = {}, path = NAMED_CANVASES_API) => {
    const response = await handle(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers: {
          host: "share.example.test",
          origin,
          cookie: `${cookieName}=session; other=ignored`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ workspaceId: "ws-1" }),
      }),
    );
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  return { sent, call };
}

it("passes the owner's canvas through with the account cookie alone", async () => {
  const { sent, call } = client(() => Response.json(answer));
  expect(await call()).toEqual({ status: 200, json: answer });
  expect(sent[0]!.url).toBe("http://relay.internal/sync/live/named-canvases");
  expect(sent[0]!.headers.get("cookie")).toBe(`${cookieName}=session`);
});

it("refuses cross-site and signed-out requests before the relay", async () => {
  const { sent, call } = client(() => Response.json(answer));
  expect((await call({ origin: "https://evil.test" })).status).toBe(404);
  expect((await call({ "sec-fetch-site": "cross-site" })).status).toBe(404);
  expect((await call({}, `${NAMED_CANVASES_API}?x=1`)).status).toBe(404);
  expect(await call({ cookie: "other=1" })).toMatchObject({
    status: 401,
    json: { code: "signed_out" },
  });
  expect(sent).toEqual([]);
});

it("answers only what the contract allows, and says when to retry or give up", async () => {
  const elsewhere = structuredClone(answer);
  elsewhere.canvas.references["A".repeat(43)]!.url = "https://evil.test/";
  for (const [relayAnswer, status] of [
    [() => Response.json({ ...answer, sourceRevision: "private" }), 404],
    [() => Response.json(elsewhere), 404],
    [() => Response.json({ ok: false }, { status: 404 }), 404],
    [() => Response.json({ ok: false }, { status: 503 }), 503],
    [() => Response.json({ ok: false }, { status: 413 }), 413],
    [() => new Response(null, { status: 413 }), 413],
  ] as const)
    expect((await client(relayAnswer).call()).status).toBe(status);
  const error = "A browser opens a home with up to 2000 canvases. This home has 2001.";
  expect(
    await client(() => Response.json({ ok: false, error }, { status: 413 })).call(),
  ).toMatchObject({ status: 413, json: { error, code: "too_many_canvases" } });
});
