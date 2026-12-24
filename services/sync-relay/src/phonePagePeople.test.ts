import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { createAccountFeedWaits } from "./accountFeed";
import { createAccountOperationRoute } from "./accountOperationRoutes";
import { createChatWakeWaits } from "./chatWakeRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorResponse } from "./errors";
import { binding, scope } from "./liveTickets.test-helper";
import { personalRouteFixture } from "./personalLiveDocumentRoutes.test-helper";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const NAMES: Record<string, string | null> = {
  "owner-1": "Ice",
  "reader-1": "Sam",
  "reader-2": "maya@example.test",
  "reader-3": null,
};

/** The owner's docs/a.md on a server that keeps no copies, with `here` on it. */
async function page(here: string[]) {
  const f = await personalRouteFixture((close) => void cleanup.push(close), { live: false });
  const signedOut = new Set<string>();
  const resolveAccountSession: ResolveAccountSession = async (request) => {
    const match = /^Bearer ([\w-]+):(phone|desktop|browser)$/u.exec(
      request.headers.get("authorization") ?? "",
    );
    if (!match || signedOut.has(match[1]!)) throw new UnauthorizedError();
    return {
      userId: match[1]!,
      sessionId: `${match[1]}-${match[2]}`,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: match[2] as "phone" | "desktop" | "browser",
    };
  };
  const peopleOnPage = vi.fn((asked: { workspaceId: string; objectId: string }) =>
    asked.workspaceId === scope.workspaceId && asked.objectId === binding.objectId ? here : [],
  );
  const lookupPresenceName = vi.fn(async (userId: string) => NAMES[userId] ?? null);
  const hub = new DiscussionActivityHub();
  const route = createAccountOperationRoute({
    storage: f.storage,
    resolveAccountSession,
    copies: () => undefined,
    nowMs: () => 2_000,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    feedWaits: createAccountFeedWaits(f.storage, hub),
    wakeWaits: createChatWakeWaits(f.storage, hub),
    runs: { read: () => ({ digest: "0".repeat(32), active: [] }) },
    peopleOnPage,
    lookupPresenceName,
  });
  const read = async (args: unknown = { objectId: binding.objectId }, as = "owner-1:phone") => {
    const response = await route(
      new Request(`http://relay.test/sync/${scope.workspaceId}/ops/pagePeople`, {
        method: "POST",
        headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
        body: JSON.stringify(args),
      }),
      { route: "account-operation", workspaceId: scope.workspaceId, operation: "pagePeople" },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  return { ...f, read, here, signedOut, peopleOnPage, lookupPresenceName };
}

const answer = (people: (string | null)[], more = 0) => ({
  status: 200,
  body: { ok: true, result: { ok: true, people: people.map((name) => ({ name })), more } },
});
const notFound = { status: 404, body: expect.objectContaining({ code: "not_found" }) };

it("names the others on a page as presence does, and never the owner on another device", async () => {
  const f = await page(["owner-1", "reader-1", "reader-2", "reader-3"]);
  expect(await f.read()).toEqual(answer(["Sam", null, null]));
  expect(f.lookupPresenceName).not.toHaveBeenCalledWith("owner-1");
  f.here.splice(1);
  expect(await f.read()).toEqual(answer([]));
});

it("names five people and counts the rest", async () => {
  const f = await page(Array.from({ length: 8 }, (_, at) => `guest-${at}`));
  expect(await f.read()).toEqual(answer(Array(5).fill(null), 3));
  expect(f.lookupPresenceName).toHaveBeenCalledTimes(5);
});

it("answers only the owner's phone, for a page it shows, and otherwise as if the page didn't exist", async () => {
  const f = await page(["reader-1"]);
  f.seed("a/.env/b.md", "secret-object");
  f.seed("docs/a.csv", "table-object");
  for (const objectId of ["missing-object", "secret-object", "table-object"])
    expect(await f.read({ objectId }), objectId).toEqual(notFound);
  for (const as of ["owner-1:desktop", "owner-1:browser", "reader-1:phone", "owner-2:phone"])
    expect(await f.read(undefined, as), as).toEqual(notFound);
  for (const args of [{}, { objectId: 1 }, { objectId: "a", path: "b" }, null, []])
    expect((await f.read(args)).status, JSON.stringify(args)).toBe(400);
  f.storage.setShowOnPhone({
    userId: "owner-1",
    workspaceId: scope.workspaceId,
    showOnPhone: false,
  });
  expect(await f.read()).toEqual(notFound);
  expect(f.peopleOnPage).not.toHaveBeenCalled();
});

it("checks again after the names are in: who is still there, the sign-in, and Show on phone", async () => {
  const f = await page(["reader-1", "reader-3"]);
  const meanwhile = (change: () => void) =>
    f.lookupPresenceName.mockImplementationOnce(async () => {
      change();
      return "Sam";
    });
  meanwhile(() => void f.here.splice(0, 1, "reader-2"));
  expect(await f.read()).toEqual(answer([null], 1));

  meanwhile(() =>
    f.storage.setShowOnPhone({
      userId: "owner-1",
      workspaceId: scope.workspaceId,
      showOnPhone: false,
    }),
  );
  expect(await f.read()).toEqual(notFound);
  f.storage.setShowOnPhone({
    userId: "owner-1",
    workspaceId: scope.workspaceId,
    showOnPhone: true,
  });
  expect((await f.read()).status).toBe(200);

  const context = f.storage as StorageContext;
  initializeAccountDeletion(context, "deletion-key");
  meanwhile(() => fenceAccount(context, "deletion-key", "owner-1", "owner-1@dohc.test"));
  expect((await f.read()).status).not.toBe(200);
});

it("answers a page hidden while the names were looked up as a missing one", async () => {
  const f = await page(["reader-1"]);
  f.lookupPresenceName.mockImplementationOnce(async () => {
    vi.spyOn(f.storage, "currentObjectPath").mockReturnValue("a/.env/b.md");
    return "Sam";
  });
  expect(await f.read()).toEqual(notFound);
  vi.restoreAllMocks();
});
