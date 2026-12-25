import { expect, it, vi } from "vitest";
import { fetchShareViewReach } from "./shareViewInfo";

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
