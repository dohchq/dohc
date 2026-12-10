import { expect, it, vi } from "vitest";
import { fetchShareViewReach, probeShareViewLog } from "./shareViewInfo";

it.each([
  [{ ops: [], nextCursor: 42, hasMore: false }, { unchanged: true }],
  [
    { ops: [{ relaySeq: 43 }], nextCursor: 43, hasMore: false },
    { unchanged: false, hasOps: true },
  ],
  [
    { ops: [], nextCursor: 43, hasMore: true },
    { unchanged: false, hasOps: true },
  ],
])("only skips a complete empty log page (%j)", async (body, expected) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body));
  await expect(
    probeShareViewLog({
      relay: { baseUrl: "https://relay.test/", token: "account", fetch },
      shareId: "share/id",
      since: 42,
    }),
  ).resolves.toEqual(expected);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]![0]).toBe(
    "https://relay.test/sync/shares/share%2Fid/log?since=42&scan=page&includeReferences=false",
  );
  expect(new Headers(fetch.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer account");
});

it.each([
  {},
  { ops: [], nextCursor: 1, hasMore: false },
  { ops: null, nextCursor: 42, hasMore: false },
])("refuses unreadable or regressed cursors (%j)", async (body) => {
  await expect(
    probeShareViewLog({
      relay: {
        baseUrl: "https://relay.test",
        token: "account",
        fetch: async () => Response.json(body),
      },
      shareId: "share",
      since: 42,
    }),
  ).rejects.toThrow("readable share log");
});

it("reads a membership's listed reach from its smallest page, and refuses one it can't read", async () => {
  const listed = {
    signature: "r1",
    visibilitySignature: "v1",
    rootLevel: "comment",
    folders: [{ path: "Team/Plans", level: "edit" }],
    groupDefault: "comment",
    groups: [{ channelWireId: "wire-news", level: "view" }],
  };
  const page = (reach: unknown) => ({ ok: true, ops: [], nextCursor: 0, hasMore: false, reach });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(page(listed)));
  await expect(
    fetchShareViewReach({
      relay: { baseUrl: "https://relay.test/", token: "account", fetch },
      shareId: "share/id",
    }),
  ).resolves.toEqual(listed);
  expect(fetch.mock.calls[0]![0]).toBe(
    "https://relay.test/sync/shares/share%2Fid/log?since=0&limit=1&includeReferences=false",
  );
  for (const body of [
    { ...page(undefined) },
    page({ ...listed, folders: [{ path: "/Team", level: "edit" }] }),
    page({ ...listed, rootLevel: "owner" }),
    page({ ...listed, folders: [{ path: "", level: "edit" }] }),
    page({ ...listed, groups: [{ channelWireId: "wire-news", level: "none" }] }),
  ]) {
    await expect(
      fetchShareViewReach({
        relay: {
          baseUrl: "https://relay.test",
          token: "account",
          fetch: async () => Response.json(body),
        },
        shareId: "share",
      }),
    ).rejects.toThrow("readable reach");
  }
});
