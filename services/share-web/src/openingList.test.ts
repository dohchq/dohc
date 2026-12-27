import { afterEach, expect, it } from "vitest";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  linkSecret,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  request,
  testHandler,
  testStorage,
} from "../../sync-relay/src/testing";
import { createShareWebApplication, isCompressibleShareWebResponse } from "./server";

const host = "share.example.test",
  origin = `https://${host}`,
  owner = "opening-owner",
  workspace = "opening-web",
  LIST = "/sync/link/current?maxFiles=48";
afterEach(closeTestStorages);

/** share-web in front of the real relay. `onList` can act before, or answer instead of, the relay's first list. */
async function openedLink(onList?: () => Response | void | Promise<Response | void>) {
  const relay = testHandler(await testStorage(), { relayExchangeKey: RELAY_EXCHANGE_KEY });
  await claimWorkspace(relay, owner, workspace);
  await putBlob(relay, owner, workspace, "Fly on Friday.");
  await appendLog(relay, owner, workspace, [
    moment("docs/plan.md", "Fly on Friday.", { originSeq: 0, recordedAtMs: 1_000 }),
  ]);
  const link = await json(
    await relay(
      request(
        owner,
        `/sync/${workspace}/shares/links`,
        jsonBody({ paths: ["docs"], access: "view" }),
      ),
    ),
  );
  const asked: string[] = [];
  const capabilities: string[] = [];
  const app = createShareWebApplication({
    relayUrl: "https://relay.example.test",
    publicRelayUrl: "https://relay.example.test",
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicHosts: new Set([host]),
    nowMs: () => 2_000,
    fetchRelay: async (call) => {
      const { pathname, search } = new URL(call.url);
      asked.push(pathname + search);
      const instead = asked.length === 2 ? await onList?.() : undefined;
      const answer = instead ?? (await relay(call));
      if (pathname === "/sync/link-exchange")
        capabilities.push(String((await json(answer.clone())).capabilityToken));
      return answer;
    },
  });
  const send = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(origin + path, { ...init, headers: { host, ...init.headers } }));
  const exchange = (headers: Record<string, string> = { "x-dohc-link-files": "1" }) =>
    send("/api/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ secret: linkSecret(link.url) }),
    });
  /** The page's own request for the list, after `opened`. */
  const list = (opened: Response, session: unknown) =>
    send("/api/view/current", {
      headers: {
        cookie: opened.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .join("; "),
        "x-dohc-link-session": String(session),
      },
    });
  const revoke = async () => {
    const revoked = await relay(
      request(
        owner,
        `/sync/shares/${String(link.shareId)}/revoke`,
        jsonBody({ workspaceId: workspace, grantId: link.grantId, expectedDependentGrantIds: [] }),
      ),
    );
    expect(revoked.status).toBe(200);
  };
  return { asked, capabilities, exchange, list, revoke };
}

it("opens a link with its file list, and again when that answer was lost", async () => {
  const f = await openedLink();
  for (const _attempt of ["lost", "tried again"]) {
    const opened = await f.exchange();
    expect(opened.status).toBe(200);
    const url = new URL(`${origin}/api/exchange`);
    expect(isCompressibleShareWebResponse(url, new Request(url, { method: "POST" }), opened)).toBe(
      false,
    );
    const text = await opened.text();
    const { current, ...rest } = JSON.parse(text);
    expect(rest).toEqual({ ok: true, session: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/u) });
    expect(current.files).toEqual([expect.objectContaining({ path: "docs/plan.md" })]);
    expect(current).toEqual(await json(await f.list(opened, rest.session)));
    expect(f.capabilities.at(-1)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    for (const capability of f.capabilities) expect(text).not.toContain(capability);
  }
  expect(f.asked).toEqual([
    "/sync/link-exchange",
    LIST,
    "/sync/link/current",
    "/sync/link-exchange",
    LIST,
    "/sync/link/current",
  ]);
});

it("answers a page that doesn't ask for the list as before", async () => {
  const f = await openedLink();
  const asking = await f.exchange();
  const { session, current } = (await asking.json()) as Record<string, unknown>;
  expect(current).toBeDefined();
  f.asked.length = 0;
  expect(await (await f.exchange({})).text()).toBe(JSON.stringify({ ok: true, session }));
  expect(f.asked).toEqual(["/sync/link-exchange"]);
});

it.each([
  ["missing", () => new Response(null, { status: 503 })],
  ["cut off", () => new Response('{"ok":true,"files":[')],
  ["not a list", () => Response.json("files")],
  ["refused", () => Response.json({ ok: false, error: "not found" }, { status: 404 })],
  ["rate-limited", () => Response.json({ ok: false }, { status: 429 })],
  ["over 12 KB", () => Response.json({ ok: true, files: ["x".repeat(12 * 1024)] })],
  [
    "lost",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
] as [string, () => Response][])("still opens a link whose list is %s", async (_name, onList) => {
  const f = await openedLink(onList);
  const opened = await f.exchange();
  expect(opened.status).toBe(200);
  const body = await json(opened);
  expect(body).toEqual({ ok: true, session: expect.any(String) });
  expect(f.asked).toEqual(["/sync/link-exchange", LIST]);
  expect((await json(await f.list(opened, body.session))).files).toHaveLength(1);
});

it("refuses the page's own read when the link was revoked before its list was read", async () => {
  const f = await openedLink(() => f.revoke());
  const opened = await f.exchange();
  expect(opened.status).toBe(200);
  const body = await json(opened);
  expect(body).toEqual({ ok: true, session: expect.any(String) });
  expect(f.asked).toEqual(["/sync/link-exchange", LIST]);
  expect((await f.list(opened, body.session)).status).toBe(404);
});
