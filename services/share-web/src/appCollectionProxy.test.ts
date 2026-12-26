import { it, expect } from "vitest";
import { forwardAppCollection } from "./appCollectionProxy";
const list = { id: "one", op: "collection.list", limit: 5 };
function forward(
  body: unknown,
  fetchRelay: (request: Request) => Promise<Response>,
  contentType = "application/json",
) {
  return forwardAppCollection({
    request: new Request("https://app.example.net/collection", {
      method: "POST",
      headers: { "content-type": contentType, cookie: "app=cookie", "x-dohc-app-proof": "proof" },
      body: JSON.stringify(body),
    }),
    relayUrl: "https://relay.example.org",
    publicationId: "a".repeat(64),
    authorityRevision: 7,
    signal: new AbortController().signal,
    fetchRelay,
  });
}
it("fixes relay destination and revision without forwarding browser credentials", async () => {
  const response = await forward({ ...list, afterPath: "responses/a.md" }, async (request) => {
    expect(request.url).toBe(
      "https://relay.example.org/sync/link/app-publications/" +
        "a".repeat(64) +
        "/collection?authorityRevision=7&limit=5&afterPath=responses%2Fa.md",
    );
    expect(Object.fromEntries(request.headers)).toEqual({});
    expect(request.redirect).toBe("manual");
    return Response.json({ records: [], nextPath: null });
  });
  expect(response.status).toBe(200);
});
it("rejects invalid and oversized requests before relay access", async () => {
  let calls = 0;
  const relay = async () => {
    calls++;
    return Response.json({ records: [], nextPath: null });
  };
  for (const body of [
    { ...list, url: "https://elsewhere.example/" },
    { ...list, authorityRevision: 1 },
    { ...list, limit: 101 },
    { ...list, afterPath: "../private" },
    { id: "one", op: "fetch" },
  ])
    expect((await forward(body, relay)).status).toBe(404);
  expect((await forward({ ...list, extra: "x".repeat(17000) }, relay)).status).toBe(404);
  expect((await forward(list, relay, "text/plain")).status).toBe(404);
  expect(calls).toBe(0);
});

it("reports a lost write reply as unavailable", async () => {
  const response = await forward(
    {
      id: "one",
      op: "collection.create",
      idempotencyKey: "first",
      fields: { destination: "Tokyo" },
    },
    async () => {
      throw new Error("connection lost");
    },
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "link_unavailable" });
});
