import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  claimWorkspace,
  closeTestStorages,
  createShare,
  request,
  resolveTestActor,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

// share-web lists a signed-in browser's workspaces with the account's cookie and its exchange key.
async function seed() {
  const storage = await testStorage();
  const h = testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveActor: (incoming, workspaceId) => {
      const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
      return match ? { userId: match[1]!, workspaceId } : resolveTestActor(incoming, workspaceId);
    },
  });
  return { storage, h };
}

const list = (h: SyncRelayHandler, userId: string, headers: Record<string, string> = {}) =>
  h(
    new Request("http://relay.test/sync/members/workspaces", {
      headers: {
        cookie: `session=${userId}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        ...headers,
      },
    }),
  );

describe("a browser's list of the account's workspaces", () => {
  it("lists only the workspaces the account owns, never one shared with it", async () => {
    const { h } = await seed();
    await claimWorkspace(h, "ana", "ana-home");
    await claimWorkspace(h, "ana", "ana-work");
    await claimWorkspace(h, "ben", "ben-home");
    await createShare(h, "ben", "ben-home", { recipientUserId: "ana", paths: ["Trip"] });
    const ana = await list(h, "ana");
    expect(ana.status).toBe(200);
    expect(ana.headers.get("cache-control")).toBe("private, no-store");
    expect(await ana.json()).toEqual({
      ok: true,
      owned: [
        { workspaceId: "ana-home", name: null },
        { workspaceId: "ana-work", name: null },
      ],
      joined: [],
    });
    expect(await (await list(h, "cara")).json()).toEqual({ ok: true, owned: [], joined: [] });
  });

  it("answers only share-web, with the account's cookie and the exchange key", async () => {
    const { h } = await seed();
    await claimWorkspace(h, "ana", "ana-home");
    for (const headers of [
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
      { origin: "https://elsewhere.test" },
    ] as Record<string, string>[])
      expect((await list(h, "ana", headers)).status, JSON.stringify(headers)).toBe(404);
    // A computer lists its account's workspaces through the account routes instead.
    expect((await h(request("ana", "/sync/members/workspaces"))).status).toBe(404);
    const posted = await h(
      new Request("http://relay.test/sync/members/workspaces", {
        method: "POST",
        headers: {
          cookie: "session=ana",
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    );
    expect(posted.status).toBe(405);
  });

  it("lists nothing for a fenced account", async () => {
    const { storage, h } = await seed();
    await claimWorkspace(h, "ana", "ana-home");
    initializeAccountDeletion(storage as unknown as StorageContext, "test-key");
    fenceAccount(storage as unknown as StorageContext, "test-key", "ana", "ana@dohc.test");
    const fenced = await list(h, "ana");
    expect(fenced.status).toBe(404);
    expect(await fenced.text()).not.toContain("ana-home");
  });
});
