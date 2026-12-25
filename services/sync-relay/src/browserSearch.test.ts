import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { createAccountFeedWaits } from "./accountFeed";
import { createAccountOperationRoute } from "./accountOperationRoutes";
import { createChatWakeWaits } from "./chatWakeRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorResponse } from "./errors";
import { hashRelayExchangeKey, verifyRelayExchangeKey } from "./linkSecurity";
import { scope } from "./liveTickets.test-helper";
import { personalRouteFixture } from "./personalLiveDocumentRoutes.test-helper";
import type { ServerCopies } from "./serverCopies";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SHARE_WEB = "https://share.test",
  EXCHANGE_KEY = "k".repeat(43),
  { workspaceId } = scope;

// `Bearer session:<user>:<session>:<kind>`, or the cookie `account=<user>:<session>:<kind>`.
const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^(?:Bearer session:|account=)([\w-]+):([\w-]+):(phone|desktop|browser)$/u.exec(
    request.headers.get("authorization") ?? request.headers.get("cookie") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[3] as "phone" | "desktop" | "browser",
  };
};

const hit = (path: string, objectId?: string) => ({
  id: path,
  kind: "page" as const,
  title: path,
  path,
  ...(objectId ? { objectId } : {}),
  snippet: `In ${path}`,
  matchedTerms: ["plan"],
  related: [],
});
const page = (path: string) => ({ path, title: path, snippet: `In ${path}` });

/** The relay's real tables and route, with the engine's answer and the copy it runs on replaced. */
async function home() {
  const f = await personalRouteFixture((close) => void cleanup.push(close), { live: false });
  f.seed("docs/plan.md", "object-plan");
  const search = vi
    .spyOn(VersionedLiveAdapter.prototype, "retrieveWorkspace")
    .mockImplementation(async () => answer([hit("docs/plan.md", "object-plan")]));
  const visit = vi.fn(
    async (_owner: string, _workspace: string, _visitor: unknown, work: (r: never) => unknown) =>
      await work({ client: {}, workspace: "copy", sync: async () => {} } as never),
  );
  const hold = vi.fn();
  const state = { filling: false };
  let copies: ServerCopies | undefined = {
    withServerCopy: visit,
    hold,
    filling: () => state.filling,
  } as unknown as ServerCopies;
  const hub = new DiscussionActivityHub();
  const route = createAccountOperationRoute({
    storage: f.storage,
    resolveAccountSession,
    copies: () => copies,
    nowMs: () => 2_000,
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    feedWaits: createAccountFeedWaits(f.storage, hub),
    wakeWaits: createChatWakeWaits(f.storage, hub),
    runs: { read: () => ({ digest: "0".repeat(32), active: [] }) },
    browser: {
      origin: SHARE_WEB,
      hasExchangeKey: (request) =>
        verifyRelayExchangeKey(
          request.headers.get("x-dohc-relay-exchange-key"),
          hashRelayExchangeKey(EXCHANGE_KEY),
        ),
    },
  });
  /** The owner's browser as share-web forwards it. An empty header is left out. */
  const ask = async (headers: Record<string, string> = {}, query = "plan", suffix = "") => {
    const sent = {
      cookie: "account=owner-1:browser-1:browser",
      origin: SHARE_WEB,
      "x-dohc-relay-exchange-key": EXCHANGE_KEY,
      "content-type": "application/json",
      ...headers,
    };
    const response = await route(
      new Request(`http://relay.test/sync/${workspaceId}/ops/searchWorkspace${suffix}`, {
        method: "POST",
        headers: Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== "")),
        body: JSON.stringify({ query }),
      }),
      { route: "account-operation", workspaceId, operation: "searchWorkspace" },
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const showOnPhone = (show: boolean) =>
    f.storage.setShowOnPhone({ userId: "owner-1", workspaceId, showOnPhone: show });
  return {
    ...f,
    ask,
    search,
    visit,
    hold,
    showOnPhone,
    state,
    withoutCopies: () => (copies = undefined),
  };
}
const answer = (results: ReturnType<typeof hit>[], extra: object = {}) => ({
  versionId: "main",
  results,
  neighbors: [],
  complete: true,
  indexBuilding: false,
  policyDegraded: false,
  mountsCovered: true,
  sharedChannelRowsUncovered: 0,
  truncated: false,
  ...extra,
});
const says = (result: object) => ({
  status: 200,
  body: { ok: true, userId: "owner-1", workspaceId, result },
});
const found = (results: object[], complete = true) =>
  says({ status: "ready", results, indexBuilding: false, truncated: false, complete });
const notFound = { status: 404, body: expect.objectContaining({ code: "not_found" }) };

it("searches the home for its owner's browser and names the account it answered", async () => {
  const f = await home();
  expect(await f.ask()).toEqual(found([page("docs/plan.md")]));
  expect(f.visit).toHaveBeenCalledWith(
    "owner-1",
    workspaceId,
    expect.objectContaining({ reason: "account", userId: "owner-1", phone: true }),
    expect.any(Function),
  );
  expect(f.hold).toHaveBeenCalledWith("owner-1", workspaceId);
});

it("answers everyone but the owner's own browser as a missing home, with or without the setting", async () => {
  const f = await home();
  // member-1 holds an Edit grant on a share of the whole workspace.
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(JSON.stringify({ kind: "workspace" }), scope.shareId);
  for (const show of [true, false]) {
    f.showOnPhone(show);
    for (const headers of <Record<string, string>[]>[
      { cookie: "account=owner-2:browser-2:browser" },
      { cookie: "account=member-1:browser-3:browser" },
      { cookie: "account=owner-1:phone-1:phone" },
      { cookie: "account=owner-1:desktop-1:desktop" },
      { cookie: "" },
      { cookie: "account=unknown" },
      { origin: "https://elsewhere.test" },
      { origin: "" },
      { "x-dohc-relay-exchange-key": "x".repeat(43) },
      { "x-dohc-relay-exchange-key": "" },
      { "content-type": "text/plain" },
    ])
      expect(await f.ask(headers), JSON.stringify({ show, headers })).toEqual(notFound);
    expect(await f.ask({}, "plan", "?q=1")).toEqual(notFound);
  }
  f.showOnPhone(true);
  const intake = vi.spyOn(f.storage.workspaces, "intake").mockReturnValue({} as never);
  expect(await f.ask()).toEqual(notFound);
  intake.mockRestore();
  const context = f.storage as StorageContext;
  initializeAccountDeletion(context, "deletion-key");
  fenceAccount(context, "deletion-key", "owner-1", "owner-1@dohc.test");
  expect(await f.ask()).toEqual(notFound);
  expect(f.visit).not.toHaveBeenCalled();
});

it("tells only the owner that search is off, and opens no copy", async () => {
  const f = await home();
  f.showOnPhone(false);
  expect(await f.ask()).toEqual(says({ status: "off" }));
  // Before it says the server has no copies.
  f.withoutCopies();
  expect(await f.ask()).toEqual(says({ status: "off" }));
  expect(f.visit).not.toHaveBeenCalled();
  f.showOnPhone(true);
  expect(await f.ask()).toMatchObject({ status: 503, body: { code: "server_busy" } });
});

it("withholds the results when Show on phone goes off, or the sign-in ends, during the search", async () => {
  const f = await home();
  f.search.mockImplementationOnce(async () => {
    f.showOnPhone(false);
    return answer([hit("docs/plan.md", "object-plan")]);
  });
  expect(await f.ask()).toEqual(says({ status: "off" }));
  f.showOnPhone(true);
  f.search.mockImplementationOnce(async () => {
    const context = f.storage as StorageContext;
    initializeAccountDeletion(context, "deletion-key");
    fenceAccount(context, "deletion-key", "owner-1", "owner-1@dohc.test");
    return answer([hit("docs/plan.md", "object-plan")]);
  });
  expect(await f.ask()).toEqual(notFound);
  expect(f.hold).not.toHaveBeenCalled();
});

it("drops a page that is gone, replaced or hidden by the time it answers, and says the answer is short", async () => {
  const f = await home();
  f.seed("a/.env/b.md", "object-secret");
  f.search.mockResolvedValue(
    answer([
      hit("docs/plan.md", "object-plan"),
      hit("docs/gone.md", "object-gone"),
      hit("a/.env/b.md", "object-secret"),
    ]),
  );
  expect(await f.ask()).toEqual(found([page("docs/plan.md")], false));
  // Another page now has the path, so the old one's passage must not show.
  f.search.mockResolvedValue(answer([hit("docs/plan.md", "object-older")]));
  expect(await f.ask()).toEqual(found([], false));
});

it("says the server is still preparing the home, and tells a copy that keeps failing apart", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanup.push(() => void vi.useRealTimers());
  const f = await home();
  // A copy that never opens, until the visit gives up.
  f.visit.mockImplementation(
    async (_owner, _workspace, visitor) =>
      await new Promise((_resolve, reject) => {
        const { signal } = visitor as { signal: AbortSignal };
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const ask = async (ms: number) => {
    const visits = f.visit.mock.calls.length;
    const asked = f.ask();
    await vi.waitFor(() => expect(f.visit).toHaveBeenCalledTimes(visits + 1));
    await vi.advanceTimersByTimeAsync(ms);
    return await asked;
  };
  f.state.filling = true;
  expect(await ask(5_000)).toEqual(says({ status: "preparing" }));
  expect(f.hold, "kept until it asks again").toHaveBeenLastCalledWith("owner-1", workspaceId, true);
  // It waited, and Show on phone went off meanwhile.
  const visits = f.visit.mock.calls.length;
  const asked = f.ask();
  await vi.waitFor(() => expect(f.visit).toHaveBeenCalledTimes(visits + 1));
  f.showOnPhone(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await asked).toEqual(says({ status: "off" }));
  f.showOnPhone(true);
  f.state.filling = false;
  expect(await ask(12_000)).toEqual({
    status: 503,
    body: expect.objectContaining({ code: "server_busy" }),
  });
});

it("tells only a phone that asks for it that the home is still being prepared", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanup.push(() => void vi.useRealTimers());
  const f = await home();
  f.visit.mockImplementation(
    async (_owner, _workspace, visitor) =>
      await new Promise((_resolve, reject) => {
        const { signal } = visitor as { signal: AbortSignal };
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const phone = { cookie: "", authorization: "Bearer session:owner-1:phone-1:phone" };
  const ask = async (suffix: string, ms: number, during = () => {}) => {
    const visits = f.visit.mock.calls.length;
    const asked = f.ask(phone, "plan", suffix);
    await vi.waitFor(() => expect(f.visit).toHaveBeenCalledTimes(visits + 1));
    during();
    await vi.advanceTimersByTimeAsync(ms);
    return await asked;
  };
  const busy = { status: 503, body: expect.objectContaining({ code: "server_busy" }) };
  f.state.filling = true;
  expect(await ask("?preparing=1", 5_000)).toEqual({
    status: 200,
    body: { ok: true, preparing: true },
  });
  expect(f.visit.mock.lastCall![2], "leaves the filling to the server").toMatchObject({
    filled: true,
  });
  expect(f.hold).toHaveBeenLastCalledWith("owner-1", workspaceId, true);
  // Show on phone went off while it waited.
  expect(await ask("?preparing=1", 5_000, () => f.showOnPhone(false))).toEqual(notFound);
  f.showOnPhone(true);
  // An app from before this answer waits as it did, and gets the answer it knows.
  f.hold.mockClear();
  expect(await ask("", 12_000)).toEqual(busy);
  expect(f.visit.mock.lastCall![2]).not.toHaveProperty("filled");
  expect(f.hold).not.toHaveBeenCalled();
  f.state.filling = false;
  expect(await ask("?preparing=1", 12_000)).toEqual(busy);
});

it("says a query without a letter or number has nothing to look for", async () => {
  const f = await home();
  f.search.mockRejectedValue(
    Object.assign(Object.create(EngineRequestError.prototype) as object, {
      wireError: { code: "INVALID_PARAMS" },
    }),
  );
  expect(await f.ask({}, "???")).toEqual(says({ status: "needs-text" }));
});

it("never shows a replaced page's passage under the page that took its place", async () => {
  const f = await home();
  vi.spyOn(VersionedLiveAdapter.prototype, "getActiveVersion").mockResolvedValue({
    id: "main",
  } as never);
  vi.spyOn(VersionedLiveAdapter.prototype, "listTextFileMetadata").mockResolvedValue([
    { path: "docs/plan.md" },
    { path: "mixed/0.excalidraw" },
  ] as never);
  // Drawings crowd the first search, so it searches the folder again after the page was replaced.
  const older = { ...hit("docs/plan.md", "object-older"), matchedTerms: ["plan", "trip"] };
  const drawings = Array.from({ length: 49 }, (_, index) =>
    hit(`mixed/${index}.excalidraw`, `drawing-${index}`),
  );
  f.search
    .mockResolvedValueOnce(answer([older, ...drawings]))
    .mockResolvedValueOnce(answer([hit("docs/plan.md", "object-plan")]));
  expect(await f.ask()).toEqual(found([], false));
  expect(f.search).toHaveBeenCalledTimes(2);
  // A passage that names no page can't be checked.
  f.search.mockResolvedValue(answer([hit("docs/plan.md")]));
  expect(await f.ask()).toEqual(found([], false));
});
