import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createAppRunner, createWorkspaceApps } from "../../apps/appStore";
import { createScopedEnds } from "../../pages/pageLive";
import { A, answerLaunch, signedIn, version } from "../../server/testApps";
import { deferred, testServer, type Answer } from "../../server/testServer";
import { createReadCache, type View, type ViewState } from "../../server/workspaceData";
import { widgetChanges } from "./changes";
import { canvasSources, shownSources, type Canvas } from "./sources";

const path = "/sync/ws-1/ops/workReferences";
const ref = (n: number) => String(n).padStart(43, "r");
const reply = (references: Record<string, unknown>, cursor?: string): Answer => ({
  status: 200,
  body: { ok: true, result: { ok: true, references }, cursor },
});
const note = { kind: "file", path: "shop/Price.md", objectId: "original" };
const list = { kind: "collection", name: "Stock", datasetId: "inventory", tableId: "items" };
const scope = { workspace: "ws-1", instance: "4" };
const tapped = { t0: expect.stringMatching(/^\d+$/) };

function setup(cards: Canvas["cards"] = [{ id: "one", reference: ref(1) }], android = false) {
  const server = testServer();
  const session = new AbortController();
  const signIn = signedIn(server, () => !session.signal.aborted);
  const runner = createAppRunner();
  const workspaceId = "ws-1";
  const apps = createWorkspaceApps({
    signIn,
    workspaceId,
    runner,
    fetch: server.fetch,
    cache: createReadCache(),
    ends: createScopedEnds(),
  });
  const held = new Map<string, unknown>();
  const data = {
    workspaceId,
    instance: 4,
    isOpen: () => true,
    state: <T>(view: View<T>): ViewState<T> => ({
      value: (held.get(view.id) as T | undefined) ?? null,
      loading: false,
      problem: null,
      failures: 0,
    }),
    save: <T>(view: View<T>, value: T) => void held.set(view.id, value),
    invalidate: vi.fn(),
  };
  const browser = {
    openBrowserAsync: vi.fn(async (_url: string, _options?: { browserPackage: string }) => {}),
    getCustomTabsSupportingBrowsersAsync: vi.fn(
      async (): Promise<{ preferredBrowserPackage?: string; servicePackages: string[] }> => ({
        preferredBrowserPackage: "org.browser",
        servicePackages: ["org.other", "org.browser"],
      }),
    ),
  };
  const host = {
    signIn,
    data,
    changes: widgetChanges(data),
    apps,
    lists: true,
    android,
    closeLibrary: vi.fn(),
    documentCollections: vi.fn((): { path: string; name: string }[] | null => null),
    loadBrowser: vi.fn(async () => browser),
    browserFailure: vi.fn(),
    openFailed: vi.fn(),
    push: vi.fn(),
    openList: vi.fn(),
  };
  const changed = vi.fn();
  const actions = canvasSources({ workspaceId, instance: 4, cards }, host, changed);
  const start = () => {
    const stop = actions.start();
    void actions.refresh();
    return stop;
  };
  return {
    ...actions,
    start,
    actionsStart: actions.start,
    changed,
    browser,
    ...host,
    host,
    held,
    server,
    session,
    runner,
  };
}

it("shows loading before the first lookup returns, including on return to the canvas", () => {
  const s = setup();
  const pending = deferred<Answer>();
  s.server.on("POST", path, () => pending.promise);
  for (let visit = 0; visit < 2; visit++) {
    let shown = s.source("one");
    s.changed.mockImplementation(() => {
      shown = s.source("one");
    });
    const close = s.start();
    expect(shown).toEqual({ kind: "loading" });
    close();
  }
});

it("names a Collection as the server names it now on each return to the canvas, after a rename elsewhere", async () => {
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: list }),
    reply({ [ref(1)]: { ...list, name: "Shelf" } }),
  );
  let close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stock" }));
  close();
  close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Shelf" }));
  close();
});

it("reads unique work references by key, skipping Room and malformed cards across batches", async () => {
  const cards = Array.from({ length: 65 }, (_, i) => ({ id: String(i), reference: ref(i) }));
  const s = setup([
    ...cards,
    { id: "copy", reference: ref(0) },
    { id: "room", reference: "room" },
    { id: "broken", reference: "other" },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list, [ref(0)]: note }), reply({ [ref(64)]: list }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("64")).toEqual({ kind: "list", name: "Stock" }));
  expect(s.server.calls.map((c) => c.body)).toEqual([
    { canvas: true, references: cards.slice(0, 64).map((c) => c.reference) },
    { canvas: true, references: [ref(64)] },
  ]);
  expect(s.source("copy")).toEqual({ kind: "page", name: "Price" });
  for (const id of ["2", "room", "broken"]) expect(s.source(id)).toEqual({ kind: "unavailable" });
  close();
  // Behind an alert or another screen, a widget keeps its name.
  expect(s.source("copy")).toEqual({ kind: "page", name: "Price" });
  expect(s.source("room")).toEqual({ kind: "unavailable" });
});

it("opens two placements of one table with their own labels and exact queries", async () => {
  const board = {
    kind: "board",
    field: "state",
    search: " shop ",
    sort: { fieldId: "price", direction: "desc" },
  } as const;
  const calendar = {
    kind: "calendar",
    field: "date",
    filters: [
      { fieldId: "price", value: 0 },
      { fieldId: "tags", value: ["a", "b"] },
    ],
  } as const;
  const s = setup([
    { id: "one", reference: ref(1), view: board },
    { id: "two", reference: ref(1), view: calendar },
    { id: "three", reference: ref(1), view: { ...board, field: "city" } },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await s.open("one");
  await s.open("two");
  expect(s.source("one")).toMatchObject({
    name: "Stock",
    presentation: "Board",
    caption: "“ shop ”",
  });
  expect(s.source("two")).toMatchObject({
    name: "Stock",
    presentation: "Calendar",
    caption: "2 filters",
  });
  expect(s.source("three")).toMatchObject({ presentation: "Board 2" });
  expect(s.openList.mock.calls).toEqual([
    ["inventory", { tableId: "items", ...board }],
    ["inventory", { tableId: "items", ...calendar }],
  ]);
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it.each([
  ["new/Price.md", "/page", tapped],
  ["new/Price.excalidraw", "/sketch", {}],
  ["new/Price.pdf", "/file", {}],
])(
  "resolves again on tap, carrying the current path %s and original identity",
  async (moved, pathname, also) => {
    const s = setup();
    s.server.on(
      "POST",
      path,
      reply({ [ref(1)]: note }),
      reply({ [ref(1)]: { ...note, path: moved } }),
      { status: 403 },
    );
    const close = s.start();
    await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
    await s.open("one");
    expect(s.push).toHaveBeenCalledWith({
      pathname,
      params: { ...scope, path: moved, objectId: note.objectId, ...also },
    });
    await s.open("one");
    expect(s.source("one")).toMatchObject({
      name: "Price" + (moved.endsWith("pdf") ? ".pdf" : ""),
    });
    expect(s.openFailed).toHaveBeenCalledOnce();
    expect(s.push).toHaveBeenCalledTimes(1);
    close();
  },
);

it("shows saved names until the server answers, keeps them when it can't, and forgets one it no longer finds", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  s.held.set("widgetNames", { [ref(1)]: { kind: "page", name: "Price" } });
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  const answer = deferred<Answer>();
  s.server.on("POST", path, () => answer.promise, reply({ [ref(1)]: null, [ref(2)]: list }));
  const close = s.start();
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  expect(s.source("two")).toEqual({ kind: "loading" });
  // A saved name never stands in for the lookup.
  expect(s.target(ref(1))).toBeNull();
  answer.resolve({ status: 503 });
  await vi.waitFor(() => expect(s.source("two")).toEqual({ kind: "unavailable" }));
  expect(s.source("one")).toEqual({ kind: "page", name: "Price" });
  await s.refresh();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.held.get("widgetNames")).toEqual({ [ref(2)]: { kind: "list", name: "Stock" } });
  close();
});

it.each([
  ["page", "Price.md", "original", false],
  ["page", "Price.md", "earlier", true],
  ["missing", "Price.md", undefined, true],
  ["sketch", "Price.excalidraw", "original", false],
  ["sketch", "Price.excalidraw", "earlier", true],
  [null, "Price.md", undefined, false],
])("a tap on a held %s at %s from %s drops the copy: %s", async (kind, at, objectId, drop) => {
  const s = setup();
  const id = (at.endsWith(".md") ? "page:" : "sketch:") + at;
  if (kind) s.held.set(id, { kind, objectId });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, path: at } }));
  const close = s.start();
  await s.open("one");
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.data.invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), drop);
  close();
});

it("keeps a failed retry on its widget and opens the recovered source on a later tap", async () => {
  const s = setup();
  const missing = reply({ [ref(1)]: null });
  s.server.on("POST", path, missing, missing, reply({ [ref(1)]: note }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "unavailable" }));
  const retry = s.open("one");
  expect(s.source("one")).toEqual({ kind: "loading" });
  await retry;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.openList).not.toHaveBeenCalled();
  expect(s.push).not.toHaveBeenCalled();
  await s.open("one");
  expect(s.push).toHaveBeenCalledWith({
    pathname: "/page",
    params: { ...scope, path: note.path, objectId: note.objectId, ...tapped },
  });
  close();
});

it("never lets a slow tap bring back what a newer lookup took away", async () => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: note }),
    () => slow.promise,
    reply({ [ref(1)]: null }),
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  await s.refresh();
  slow.resolve(reply({ [ref(1)]: note }));
  await tap;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.target(ref(1))).toBeNull();
  expect(s.held.get("widgetNames")).toEqual({});
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it("shows what a lookup found after an earlier tap was told something else", async () => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: note }),
    reply({ [ref(1)]: note }),
    () => slow.promise,
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  const newer = s.refresh();
  await tap;
  slow.resolve(reply({ [ref(1)]: null }));
  await newer;
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  close();
});

it("a later tap wins over a slow lookup, even before the first batch finishes", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    () => slow.promise,
    () => slow.promise,
    reply({ [ref(2)]: null }),
  );
  const close = s.start();
  const earlier = s.open("one");
  await s.open("two");
  slow.resolve(reply({ [ref(1)]: note, [ref(2)]: list }));
  await earlier;
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  expect(s.source("two")).toEqual({ kind: "unavailable" });
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it.each(["sign out", "switch", "blur"])("discards results after %s", async (why) => {
  const s = setup();
  const slow = deferred<Answer>();
  s.server.on("POST", path, () => slow.promise);
  const close = s.start();
  const opening = s.open("one");
  if (why === "sign out") s.session.abort();
  if (why === "switch") s.data.instance++;
  if (why === "blur") close();
  slow.resolve(reply({ [ref(1)]: note }));
  await opening;
  expect(s.source("one")).toEqual({ kind: why === "blur" ? "loading" : "unavailable" });
  expect(s.push).not.toHaveBeenCalled();
  close();
});

it("launches through the existing runner, survives navigation and never starts an unapproved version", async () => {
  const s = setup();
  const app = { kind: "app", ...version(A, true, "events/signup", "owner") };
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: app }),
    reply({ [ref(1)]: app }),
    reply({ [ref(1)]: { ...app, approved: false } }),
  );
  answerLaunch(s.server);
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "app", name: "signup" }));
  expect(s.runner.state()).toBeNull();
  await s.open("one");
  expect(s.push).toHaveBeenCalledWith("/app-run");
  close();
  expect(s.runner.state()?.publicationId).toBe(A);
  s.runner.end();
  const back = s.start();
  await s.open("one");
  expect(s.runner.state()).toBeNull();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  expect(s.push).toHaveBeenCalledTimes(1);
  back();
});

it("preserves literal percent sequences through Expo navigation to files and lists", async () => {
  const file = "trip/Trip%20Plans%2F + #&東京.md";
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2), view: { kind: "table", search: "%20" } },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, path: file }, [ref(2)]: list }));
  const stop = s.start();
  await s.open("one");
  await s.open("two");
  const received: Record<string, unknown>[] = [];
  function Destination() {
    received.push(useLocalSearchParams());
    return null;
  }
  for (const [route] of s.push.mock.calls) {
    const value = parseQueryParams(resolveHref(route), { name: route.pathname });
    renderToStaticMarkup(
      createElement(LocalRouteParamsContext, { value }, createElement(Destination)),
    );
  }
  expect(received).toMatchObject([{ path: file }]);
  expect(s.openList).toHaveBeenCalledWith("inventory", {
    tableId: "items",
    kind: "table",
    search: "%20",
  });
  stop();
});

it("never hands off a saved query after the selected canvas closes", async () => {
  const s = setup([
    {
      id: "one",
      reference: ref(1),
      view: { kind: "table", filters: [{ fieldId: "price", value: 12 }] },
    },
  ]);
  const pending = deferred<Answer>();
  const stock = reply({ [ref(1)]: list });
  s.server.on("POST", path, stock, () => pending.promise);
  const stop = s.start();
  const opening = s.open("one");
  stop();
  pending.resolve(stock);
  await opening;
  expect(s.openList).not.toHaveBeenCalled();
});

const web = (id: string, url: string, profile: "default" | "incognito" = "default") =>
  ({ id, reference: "browser", browser: { url, profile, title: "Trip guide" } }) as const;

it("opens each saved page by placement without any work lookups", async () => {
  const one = web("one", "https://example.com/one"),
    two = web("two", "https://example.com/two");
  const s = setup([one, two]);
  const { openBrowserAsync } = s.browser;
  const close = s.start();
  expect(s.source("one")).toMatchObject({
    kind: "browser",
    name: "Trip guide",
    host: "example.com",
    desktop: false,
  });
  const opening = s.open("one");
  expect(s.source("one").kind).toBe("loading");
  expect(s.source("two").kind).toBe("browser");
  await opening;
  await s.open("two");
  expect(openBrowserAsync.mock.calls).toEqual([[one.browser.url], [two.browser.url]]);
  expect(s.server.calls).toEqual([]);
  close();
});

it("treats a work card from a newer dohc as work even when it carries a browser field", async () => {
  const card = { id: "one", reference: ref(1), browser: { url: "not an address" } };
  const s = setup([card]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stock" }));
  await s.open("one");
  expect(s.openList).toHaveBeenCalled();
  expect(s.loadBrowser).not.toHaveBeenCalled();
  close();
});

it("keeps private, local and server destinations visible without opening them", async () => {
  const cards = [
    web("private", "https://example.org/", "incognito"),
    ...[
      "http://example.org",
      "https://dohc.example.com",
      "https://sub.dohc.example.com.",
      "https://dohc.example.com..",
      "https://localhost",
      "https://work.local",
      "https://127.1",
      "https://[::1]",
      "https://192.168.0.1",
      "https://desk.internal",
    ].map((url) => web(url, url)),
  ];
  const s = setup(cards);
  const close = s.start();
  for (const { id } of cards) {
    expect(s.source(id)).toMatchObject({ kind: "browser", desktop: true });
    await s.open(id);
  }
  expect(s.loadBrowser).not.toHaveBeenCalled();
  close();
});

it.each(["change canvas", "sign out", "switch home"])(
  "abandons a deferred browser launch on %s",
  async (action) => {
    const s = setup([web("one", "https://example.com/trip")]);
    const load = deferred<typeof s.browser>();
    s.loadBrowser.mockReturnValue(load.promise);
    const close = s.start();
    const opening = s.open("one");
    expect(s.loadBrowser).toHaveBeenCalledOnce();
    if (action === "sign out") s.session.abort();
    else if (action === "switch home") s.data.instance++;
    else close();
    load.resolve(s.browser);
    await opening;
    expect(s.browser.openBrowserAsync).not.toHaveBeenCalled();
    close();
  },
);

it("reveals retry after a failed launch and retries only on the original canvas", async () => {
  const s = setup([web("one", "https://example.com/trip"), { id: "other", reference: ref(1) }]);
  s.server.on("POST", path, reply({ [ref(1)]: null }));
  s.loadBrowser.mockRejectedValueOnce(Error());
  const close = s.start();
  await s.open("one");
  expect(s.source("one").kind).toBe("browser");
  expect(s.closeLibrary).toHaveBeenCalledBefore(s.browserFailure);
  expect(s.push).not.toHaveBeenCalled();
  const retry = s.browserFailure.mock.calls[0]![0];
  await s.open("other");
  await retry();
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith("https://example.com/trip");
  close();
  await retry();
  expect(s.loadBrowser).toHaveBeenCalledTimes(2);
});

it("targets the Android browser and never dispatches an unscoped URL", async () => {
  const page = web("one", "https://www.youtube.com/");
  const s = setup([page], true);
  const close = s.start();
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith(page.browser.url, {
    browserPackage: "org.browser",
  });
  expect(s.closeLibrary).not.toHaveBeenCalled();
  expect(s.source("one").kind).toBe("browser");
  s.browser.getCustomTabsSupportingBrowsersAsync.mockResolvedValue({ servicePackages: [] });
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce();
  expect(s.closeLibrary).toHaveBeenCalledBefore(s.browserFailure);
  close();
});

it("uses an installed Custom Tabs service when the Android default lacks one", async () => {
  const page = web("one", "https://example.com/trip");
  const s = setup([page], true);
  s.browser.getCustomTabsSupportingBrowsersAsync.mockResolvedValue({
    servicePackages: ["org.other"],
  });
  const close = s.start();
  await s.open("one");
  expect(s.browser.openBrowserAsync).toHaveBeenCalledWith(page.browser.url, {
    browserPackage: "org.other",
  });
  expect(s.browserFailure).not.toHaveBeenCalled();
  close();
});

it("checks the current canvas again after Android chooses a browser", async () => {
  const s = setup([web("one", "https://example.org/")], true);
  const lookup = deferred<{ servicePackages: string[] }>();
  s.browser.getCustomTabsSupportingBrowsersAsync.mockReturnValue(lookup.promise);
  const close = s.start();
  const opening = s.open("one");
  await vi.waitFor(() =>
    expect(s.browser.getCustomTabsSupportingBrowsersAsync).toHaveBeenCalledOnce(),
  );
  close();
  lookup.resolve({ servicePackages: ["org.browser"] });
  await opening;
  expect(s.browser.openBrowserAsync).not.toHaveBeenCalled();
  expect(s.browserFailure).not.toHaveBeenCalled();
});

it("distinguishes multiple placements of the same list switched to table", async () => {
  const s = setup([
    { id: "a", reference: ref(1) },
    {
      id: "b",
      reference: ref(1),
      view: { kind: "table", filters: [{ fieldId: "paid", value: true }] },
    },
    {
      id: "c",
      reference: ref(1),
      view: { kind: "table", filters: [{ fieldId: "paid", value: false }] },
    },
  ]);
  s.server.on("POST", path, reply({ [ref(1)]: list }));
  const close = s.start();
  await s.refresh();
  expect(s.source("b")).not.toEqual(s.source("c"));
  expect(s.source("b")).toMatchObject({ presentation: "List 2" });
  close();
});

it("names a placed Document Collection as it names itself, once the list is read", async () => {
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { kind: "file", path: "work/Stops/collection.yaml", objectId: "yaml" } }),
  );
  const stop = s.start();
  expect(s.placesDocumentCollection()).toBe(false);
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Stops" }));
  expect(s.placesDocumentCollection()).toBe(true);
  s.documentCollections.mockReturnValue([{ path: "work/Stops", name: "Delivery stops" }]);
  expect(s.source("one")).toEqual({ kind: "list", name: "Delivery stops" });
  stop();
});

it("shows a placed Document Collection as a Collection and opens it in its workspace, percent sequences kept", async () => {
  const folder = "work/Clients 100%25";
  const s = setup();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { kind: "file", path: folder + "/collection.yaml", objectId: "yaml" } }),
  );
  const stop = s.start();
  await vi.waitFor(() => expect(s.source("one")).toEqual({ kind: "list", name: "Clients 100%25" }));
  await s.open("one");
  expect(s.push).toHaveBeenCalledTimes(1);
  const [route] = s.push.mock.calls[0]!;
  expect(route).toMatchObject({ pathname: "/document-collection" });
  const received: Record<string, unknown>[] = [];
  function Destination() {
    received.push(useLocalSearchParams());
    return null;
  }
  const value = parseQueryParams(resolveHref(route), { name: route.pathname });
  renderToStaticMarkup(
    createElement(LocalRouteParamsContext, { value }, createElement(Destination)),
  );
  expect(received).toEqual([{ ...scope, path: folder }]);
  expect(s.openList).not.toHaveBeenCalled();
  stop();
});

const at = (file: typeof note, id: string) => ({ ...file, currentChange: { id } });
const edited = (...files: string[]) => ({ files, fileListUnchanged: true }) as const;

it("marks a file changed since the last look, asks once though the feed then names it, and clears it when its work opens", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
  ]);
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: at(note, "m2"), [ref(2)]: list }, "0.9.0"));
  const close = s.start();
  // The feed goes on from where it stopped, so it names a change this lookup already holds: before its answer, or after.
  s.follow(edited("original"), "0.8.0");
  await vi.waitFor(() => expect(s.change("one")).toMatchObject({ landed: false }));
  s.follow(edited("original"), "0.9.0");
  await Promise.resolve();
  expect(s.server.calls).toHaveLength(1);
  expect(s.change("two")).toBeNull();
  s.saw(["one", "two"]);
  expect(s.change("one")).toMatchObject({ landed: true });
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m2" });
  await s.open("one");
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.change("one")).toBeNull();
  close();
});

it("asks again when a file changes while its lookup is on its way", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  const slow = deferred<Answer>();
  s.server.on("POST", path, () => slow.promise, reply({ [ref(1)]: at(note, "m2") }, "0.6.0"));
  const close = s.start();
  s.follow(edited("original"), "0.6.0");
  slow.resolve(reply({ [ref(1)]: at(note, "m1") }, "0.5.0"));
  await vi.waitFor(() => expect(s.change("one")).not.toBeNull());
  expect(s.server.calls).toHaveLength(2);
  close();
});

it("asks about only the placed files the feed names, and again about one it couldn't ask", async () => {
  const other = { ...note, path: "shop/Hours.md", objectId: "hours" };
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "two", reference: ref(2) },
    { id: "three", reference: ref(3) },
  ]);
  const slow = deferred<Answer>();
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: at(note, "a1"), [ref(2)]: at(other, "b1"), [ref(3)]: list }, "0.1.0"),
    () => slow.promise,
    { status: 503 },
    reply({ [ref(2)]: at(other, "b2") }, "0.4.0"),
  );
  const close = s.start();
  await vi.waitFor(() => expect(s.source("two").kind).toBe("page"));
  s.follow({ chats: ["chat"] }, "0.2.0");
  s.follow(edited("unplaced"), "0.2.0");
  expect(s.server.calls).toHaveLength(1);
  s.follow(edited("original"), "0.2.0");
  s.follow(edited("hours"), "0.3.0");
  slow.resolve(reply({ [ref(1)]: at(note, "a2") }, "0.2.0"));
  await vi.waitFor(() => expect(s.server.calls).toHaveLength(3));
  expect(s.change("one")).not.toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(s.change("two")).toBeNull();
  s.follow(edited("unplaced"), "0.4.0");
  await vi.waitFor(() => expect(s.change("two")).not.toBeNull());
  const asked = (n: number) => ({ canvas: true, references: [ref(n)] });
  expect(s.server.calls.slice(1).map((c) => c.body)).toEqual([asked(1), asked(2), asked(2)]);
  close();
  s.follow(edited("original"), "0.5.0");
  expect(s.server.calls).toHaveLength(4);
});

it("doesn't count a change as seen behind its spinner, nor use up one that a tap found", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  const slow = deferred<Answer>();
  s.server.on("POST", path, reply({ [ref(1)]: at(note, "m1") }, "0.1.0"), () => slow.promise);
  const close = s.start();
  await vi.waitFor(() => expect(s.source("one").kind).toBe("page"));
  const tap = s.open("one");
  expect(s.source("one")).toEqual({ kind: "loading" });
  s.changes.take(new Map([[ref(1), { id: "m2" }]]));
  s.saw(["one"]);
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m1" });
  slow.resolve(reply({ [ref(1)]: at(note, "m2") }, "0.2.0"));
  await tap;
  expect(s.push).toHaveBeenCalledOnce();
  expect(s.change("one")).toMatchObject({ landed: false });
  close();
});

it.each(["", " though the app left and came back", " though its layout changed"])(
  "counts nothing as seen while a web page covers the canvas%s",
  async (meanwhile) => {
    const cards: Canvas["cards"] = [
      { id: "one", reference: ref(1) },
      { id: "web", reference: "browser", browser: { url: "https://example.org/", title: "Shop" } },
    ];
    const s = setup(cards);
    s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
    s.server.on("POST", path, () => reply({ [ref(1)]: at(note, "m2") }, "0.1.0"));
    const closed = deferred<void>();
    s.browser.openBrowserAsync.mockImplementation(() => closed.promise);
    let now: ReturnType<typeof canvasSources> = s;
    let close = s.start();
    const visit = s.open("web");
    await vi.waitFor(() => expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce());
    if (meanwhile) {
      close();
      if (meanwhile.includes("layout"))
        now = canvasSources({ workspaceId: "ws-1", instance: 4, cards }, s.host, s.changed);
      close = now.start();
      void now.refresh();
    }
    await vi.waitFor(() => expect(now.change("one")).not.toBeNull());
    now.saw(["one"]);
    expect(s.changes.browsing()).toBe(true);
    expect(now.change("one")).toMatchObject({ landed: false });
    expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m1" });
    closed.resolve();
    await visit;
    expect(s.changes.browsing()).toBe(false);
    now.saw(["one"]);
    expect(now.change("one")).toMatchObject({ landed: true });
    close();
  },
);

it("hears the sheet under a web page close while the canvas is locked, and counts changes once it is back", async () => {
  const s = setup([
    { id: "one", reference: ref(1) },
    { id: "web", reference: "browser", browser: { url: "https://example.org/", title: "Shop" } },
  ]);
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, () => reply({ [ref(1)]: at(note, "m2") }, "0.1.0"));
  // iOS never says that a page closed when its sheet takes it along.
  s.browser.openBrowserAsync.mockImplementation(() => new Promise(() => {}));
  let close = s.start();
  void s.open("web");
  await vi.waitFor(() => expect(s.browser.openBrowserAsync).toHaveBeenCalledOnce());
  close();
  // Locked: no canvas is drawn, and the page is still over the screen until its sheet closes.
  const locked = shownSources(null, s.changes);
  expect(locked.browsing()).toBe(true);
  locked.sheetClosed();
  expect(locked.browsing()).toBe(false);
  const back = canvasSources(
    { workspaceId: "ws-1", instance: 4, cards: [{ id: "one", reference: ref(1) }] },
    s.host,
    s.changed,
  );
  close = back.start();
  void back.refresh();
  await vi.waitFor(() => expect(back.change("one")).not.toBeNull());
  back.saw(["one"]);
  expect(back.change("one")).toMatchObject({ landed: true });
  expect(s.held.get("widgetsSeen2")).toEqual({ [ref(1)]: "m2" });
  close();
});

it("opens what changed in a marked file from the change last seen, and keeps the mark", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, currentChange: { id: "m2" } } }));
  // Nothing is marked yet, so there is nothing to open.
  await s.openChange("one");
  let stop = s.start();
  await vi.waitFor(() => expect(s.change("one")).toMatchObject({ since: "m1" }));
  await s.openChange("one");
  // A second tap while the screen slides in opens nothing more.
  await s.openChange("one");
  const params = { ...scope, path: note.path, objectId: "original", since: "m1" };
  expect(s.push.mock.calls).toEqual([[{ pathname: "/file-changes", params }]]);
  expect(s.change("one")).not.toBeNull();
  stop();
  // Back on the canvas, before it has asked again where the file is, which has moved.
  s.server.on(
    "POST",
    path,
    reply({ [ref(1)]: { ...note, path: "b.md", currentChange: { id: "m2" } } }),
  );
  stop = s.actionsStart();
  await s.openChange("one");
  expect(s.push).toHaveBeenLastCalledWith({
    pathname: "/file-changes",
    params: { ...params, path: "b.md" },
  });
  expect(s.source("one")).toEqual({ kind: "page", name: "b" });
  stop();
});

it("tells a marked file that is gone from a server it can't ask", async () => {
  const s = setup();
  s.held.set("widgetsSeen2", { [ref(1)]: "m1" });
  s.server.on("POST", path, reply({ [ref(1)]: { ...note, currentChange: { id: "m2" } } }));
  s.start()();
  s.changes.take(new Map([[ref(1), { id: "m2" }]]));
  const stop = s.actionsStart();
  s.server.on("POST", path, { status: 503, body: {} });
  await s.openChange("one");
  expect(s.openFailed).toHaveBeenCalledOnce();
  s.server.on("POST", path, reply({ [ref(1)]: null }));
  await s.openChange("one");
  expect(s.openFailed).toHaveBeenCalledOnce();
  expect(s.push).not.toHaveBeenCalled();
  expect(s.change("one")).toBeNull();
  expect(s.source("one")).toEqual({ kind: "unavailable" });
  stop();
});
