import { canvasFolder, createdRoomId, marker, type Layout } from "@dohc/workspace-contracts/canvas";
import { expect, it, vi } from "vitest";
import { createAccount } from "../../server/account";
import { createServerClient } from "../../server/client";
import { createCacheRows } from "../../server/cacheRows";
import { keptDisk } from "../../server/testKeptDisk";
import {
  deferred,
  memoryStore,
  serveSessionEnd,
  testServer,
  type Answer,
} from "../../server/testServer";
import {
  cacheScope,
  createReadCache,
  createWorkspaceData,
  FEED_FAILURES_SHOWN,
  views,
} from "../../server/workspaceData";
import { FEED_HOLD_MS } from "../../server/workspaceReads";
import { roomBinding } from "../overview";
import { changeWidget } from "./widget";
import { canvasCreation } from "./create";
import { connectedCanvases, nextCanvasTitle, shownCards } from "./model";

const id = crypto.randomUUID();
const path = marker(id);
const group = {
  id: "local-id",
  channelWireId: "stable",
  kind: "group",
  type: "chat",
  name: "Renamed",
  fileFolder: canvasFolder(id),
  threads: [],
};
const layout: Layout = {
  version: 1,
  id,
  title: "Fair",
  channelName: "Original",
  roomId: "stable",
  cards: ["board", "table"].map((kind, z) => ({
    id: crypto.randomUUID(),
    reference: "a".repeat(43),
    z,
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    view: { kind: kind === "board" ? "board" : "table", search: String(z), sort: null },
  })),
};
const op = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, cursor: "0.1.0", result },
});
const read = (value: unknown, at = path) => op({ ok: true, path: at, text: JSON.stringify(value) });
const files = (objectId = "a") => op({ ok: true, files: [{ path, objectId }] });
const chats = (...groups: unknown[]) => op({ ok: true, groups });
const prefix = "/sync/home/ops/";

function fixture() {
  const server = testServer();
  const cache = createReadCache();
  const current = vi.fn(() => true);
  const client = createServerClient({
    origin: server.origin,
    token: "test",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  const signIn = { client, isCurrent: current, userId: "owner", origin: server.origin };
  server.on("POST", prefix + "listFiles", files());
  server.on("POST", prefix + "groupsFull", chats(group));
  server.on("POST", prefix + "readText", read(layout));
  function open(sleep?: () => Promise<void>) {
    const data = createWorkspaceData({ signIn, workspaceId: "home", cache, sleep });
    const model = connectedCanvases(data, signIn);
    const close = model.subscribe(() => {});
    return { data, model, close, rows: () => model.snapshot().canvases };
  }
  return { server, open, current, cache, signIn };
}

const widget = {
  id: crypto.randomUUID(),
  reference: "b".repeat(43),
  z: 2,
  bounds: { x: 0, y: 400, width: 336, height: 244 },
};
const target = { id, objectId: "a", roomId: "stable", channelName: layout.channelName };
const add = {
  ...target,
  requestId: crypto.randomUUID(),
  changes: [],
  additions: [
    {
      id: widget.id,
      bounds: widget.bounds,
      source: { kind: "file", path: "List.md", objectId: "list" },
    },
  ],
} as const;
const arrange = prefix + "arrangeCanvas";
const receipt = op({ ok: true, path, objectId: "a", insertedCard: widget });
const withWidget = (card = widget) => read({ ...layout, cards: [...layout.cards, card] });

it("offers Undo for the inserted widget and checks removal against the live marker", async () => {
  const { open, server, signIn } = fixture();
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on("POST", arrange, receipt, op({ ok: true, path, objectId: "a" }));
  server.on("POST", prefix + "readText", withWidget(), read(layout));
  const added = await changeWidget(data, signIn, add);
  expect(added).toEqual({ status: "added", original: widget });
  if (added.status !== "added" || !added.original) throw Error("Missing placement");
  const undo = {
    ...target,
    requestId: crypto.randomUUID(),
    changes: [{ before: added.original, to: null }],
  };
  expect(await changeWidget(data, signIn, undo)).toEqual({ status: "removed" });
  expect(server.calls.filter((call) => call.path === arrange).map((call) => call.body)).toEqual([
    add,
    undo,
  ]);
  close();
  data.stop();
});

it("never adopts a later desktop edit or a lost reply as the original widget", async () => {
  const { open, server, signIn } = fixture();
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on(
    "POST",
    arrange,
    receipt,
    receipt,
    receipt,
    "offline",
    op({ ok: true, path, objectId: "a" }),
  );
  server.on(
    "POST",
    prefix + "readText",
    withWidget({ ...widget, reference: "c".repeat(43) }),
    withWidget({ ...widget, z: 7 }),
    withWidget({ ...widget, bounds: { ...widget.bounds, x: 100 } }),
    withWidget(),
    withWidget(),
    read(layout),
  );
  for (let i = 0; i < 5; i++)
    expect(await changeWidget(data, signIn, add)).toEqual({ status: "added" });
  expect(await changeWidget(data, signIn, add)).toEqual({ status: "unconfirmed" });
  expect(server.calls.filter((call) => call.path === arrange)).toHaveLength(6);
  close();
  data.stop();
});

it("checks the original canvas, sign-in and marker object across a placement", async () => {
  const { open, server, signIn, current } = fixture();
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on("POST", arrange, receipt);
  for (const change of [{ roomId: "another" }, { channelName: "other" }, { objectId: "b" }])
    expect(await changeWidget(data, signIn, { ...add, ...change })).toEqual({ status: "refused" });
  server.on("POST", prefix + "readText", withWidget());
  server.on("POST", prefix + "listFiles", files("replacement"));
  expect(await changeWidget(data, signIn, add)).toEqual({ status: "unconfirmed" });
  current.mockReturnValue(false);
  expect(await changeWidget(data, signIn, add)).toEqual({ status: "closed" });
  expect(server.calls.filter((call) => call.path === arrange)).toHaveLength(1);
  close();
  data.stop();
});

it("refuses Undo when the marker it was loading shows the widget moved", async () => {
  const { open, server, signIn } = fixture();
  server.on("POST", prefix + "readText", withWidget());
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const pending = deferred<Answer>();
  server.on(
    "POST",
    prefix + "readText",
    () => pending.promise,
    withWidget({ ...widget, z: 12 }),
    read(layout),
  );
  server.on("POST", arrange, op({ ok: true, path, objectId: "a" }));
  server.on("GET", feedPath(1), change(2, { files: ["a"] }));
  server.on("GET", feedPath(2), () => deferred<Answer>().promise);
  data.resume();
  await expect.poll(() => rows()[0]?.status).toBe("loading");
  const undo = {
    ...target,
    requestId: crypto.randomUUID(),
    changes: [{ before: widget, to: null }],
  };
  const result = await changeWidget(data, signIn, undo);
  pending.resolve(withWidget());
  expect(result.status).toBe("refused");
  expect(server.calls.filter((call) => call.path === arrange)).toHaveLength(0);
  close();
  data.stop();
});

it("keeps repeated placements and binds only the exact wire, folder and chat Group", async () => {
  const { open, server } = fixture();
  const { model, rows } = open();
  await expect
    .poll(rows)
    .toEqual([
      { id, objectId: "a", status: "ready", layout, roomId: "stable", groupId: "local-id" },
    ]);
  const initial = rows()[0]!;
  await model.refresh();
  expect(rows()[0]).toBe(initial);
  for (const different of [
    { kind: "dm" },
    { type: "posts" },
    { fileFolder: canvasFolder(crypto.randomUUID()) },
    { channelWireId: "other", name: layout.channelName },
    { channelWireId: undefined, id: "stable" },
  ]) {
    server.on("POST", prefix + "groupsFull", chats({ ...group, ...different }));
    await model.refresh();
    expect(rows()).toEqual([{ id, status: "room-unavailable", title: layout.title }]);
  }
  server.on("POST", prefix + "groupsFull", chats(group, { ...group, id: "other" }));
  await model.refresh();
  expect(rows()).toEqual([{ id, status: "room-unavailable", title: layout.title }]);
  server.on("POST", prefix + "groupsFull", chats({ ...group, fileFolder: null }));
  await model.refresh();
  expect(rows()).toEqual([{ id, status: "locked", title: layout.title }]);
});

const drawing = [{ id, status: "ready", layout }];

it("rejects repeated wires and conflicting local IDs until the next unambiguous listing", async () => {
  const { open, server } = fixture();
  const { data, model, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on("POST", prefix + "groupsFull", chats(group, group));
  await data.refresh(views.chats);
  // The store can reuse the original Group for both occurrences.
  const repeated = data.state(views.chats).value!;
  expect(repeated).toHaveLength(2);
  expect(repeated[0]).toBe(repeated[1]);
  expect(rows()[0]?.status).toBe("room-unavailable");
  const conflict = { ...group, channelWireId: undefined, fileFolder: null };
  for (const answer of [chats(group, conflict), chats(conflict, group)]) {
    server.on("POST", prefix + "groupsFull", answer);
    await data.refresh(views.chats);
    expect(rows()[0]?.status).toBe("room-unavailable");
    expect(model.snapshot().drawn).toEqual(rows());
  }
  server.on("POST", prefix + "groupsFull", chats(group));
  await data.refresh(views.chats);
  expect(rows()[0]?.status).toBe("ready");
  expect(model.snapshot().drawn).toEqual(drawing);
  close();
  data.stop();
});

/** A phone with the canvas saved, launched again from the same disk. */
async function relaunched(
  prepare?: (f: ReturnType<typeof fixture>) => void,
  /** What the first launch lists. A list the server has not settled is always read again. */
  listed: Answer = files(),
) {
  const disk = keptDisk().cache;
  const f = fixture();
  f.server.on("POST", prefix + "listFiles", listed);
  const launch = () => {
    const rows = createCacheRows(disk.launch());
    const data = createWorkspaceData({
      signIn: f.signIn,
      workspaceId: "home",
      cache: createReadCache(rows),
    });
    const model = connectedCanvases(data, f.signIn);
    const close = model.subscribe(() => {});
    return { data, model, close, rows, snapshot: model.snapshot };
  };
  const first = launch();
  await expect.poll(() => first.snapshot().canvases[0]?.status).toBe("ready");
  first.close();
  first.data.stop();
  await first.rows.flush();
  prepare?.(f);
  f.server.calls.length = 0;
  return { ...f, ...launch(), launch, paths: () => f.server.calls.map((c) => c.path) };
}

it("draws a saved canvas while every read waits, and confirms nothing from it", async () => {
  const held = deferred<Answer>();
  const phone = await relaunched(({ server }) => {
    for (const read of ["listFiles", "groupsFull", "readText"])
      server.on("POST", prefix + read, () => held.promise);
  });
  await expect.poll(() => phone.snapshot().drawn).toEqual(drawing);
  expect(phone.snapshot()).toMatchObject({ status: "loading", canvases: [] });
  expect(nextCanvasTitle(phone.snapshot())).toBeNull();
  expect(phone.paths().sort()).toEqual(
    ["groupsFull", "listFiles", "readText"].map((read) => prefix + read),
  );
  const pin = { workspaceId: "home", instance: phone.data.instance, canvasId: id };
  const room = { ...pin, groupId: group.id, roomId: "stable", channelName: "Original" };
  expect(roomBinding(room, phone.snapshot())).toBeNull();
  phone.close();
  phone.data.stop();
});

it("never writes to a saved canvas the server has not confirmed", async () => {
  const phone = await relaunched(({ server }) => {
    server.on("POST", prefix + "readText", "offline");
  });
  await expect.poll(() => phone.snapshot().canvases[0]?.status).toBe("error");
  expect(phone.snapshot().drawn).toEqual(drawing);
  expect(nextCanvasTitle(phone.snapshot())).toBeNull();
  expect((await changeWidget(phone.data, phone.signIn, add)).status).toBe("refused");
  expect(phone.paths()).not.toContain(arrange);
  phone.close();
  phone.data.stop();
});

/** An answer that puts the server's log at `log`. */
const at = (log: number, result: unknown): Answer => ({
  status: 200,
  body: { ok: true, cursor: `0.${log}.0`, result },
});
const settled = (...more: object[]) => ({
  ok: true,
  settled: true,
  files: [{ path, objectId: "a" }, ...more],
});

const never = () => deferred<Answer>().promise;
const grouped = (log: number) => at(log, { ok: true, groups: [group] });
const titled = (title: string, log = 1) =>
  at(log, { ok: true, path, text: JSON.stringify({ ...layout, title }) });

it("opens a saved canvas on its own read while the launch list is on its way, and still takes that list", async () => {
  const list = deferred<Answer>();
  const text = deferred<Answer>();
  const phone = await relaunched(
    ({ server }) => {
      server.on("POST", prefix + "listFiles", () => list.promise);
      server.on("POST", prefix + "readText", () => text.promise);
    },
    at(1, settled()),
  );
  await expect.poll(() => phone.snapshot().status).toBe("ready");
  // Only its own read names the Room that messages go to.
  expect(phone.snapshot().canvases).toEqual([{ id, status: "loading" }]);
  text.resolve(titled("Applied late"));
  await expect
    .poll(() => phone.snapshot().canvases[0])
    .toMatchObject({ status: "ready", layout: { title: "Applied late" } });
  // An upgraded server can list more with nothing new in its log.
  list.resolve(at(1, settled({ path: ".env.example", objectId: "env" })));
  await expect.poll(() => phone.data.state(views.files).value).toHaveLength(2);
  phone.close();
  phone.data.stop();
});

it("adds a widget while the launch list is on its way, without asking for another", async () => {
  const list = deferred<Answer>();
  const phone = await relaunched(
    ({ server }) => {
      server.on("POST", prefix + "listFiles", () => list.promise);
      server.on(
        "POST",
        prefix + "readText",
        at(1, { ok: true, path, text: JSON.stringify(layout) }),
      );
    },
    at(1, settled()),
  );
  await expect.poll(() => phone.snapshot().canvases[0]?.status).toBe("ready");
  phone.server.on("POST", arrange, receipt);
  phone.server.on("POST", prefix + "readText", withWidget());
  const adding = changeWidget(phone.data, phone.signIn, add);
  const count = (name: string) => phone.paths().filter((p) => p === prefix + name).length;
  // The layout is read again at once: nothing holds it back for the list.
  await expect.poll(() => count("readText")).toBe(2);
  list.resolve(at(1, settled()));
  expect(await adding).toEqual({ status: "added", original: widget });
  expect(count("listFiles")).toBe(1);
  phone.close();
  phone.data.stop();
});

it.each([
  { name: "only a chat changed", log: 3, feed: () => change(3, { chats: ["t"] }), ready: true },
  { name: "the log was restored to an earlier point", log: 0 },
  { name: "the server had not settled its list", log: 1, listed: files() },
  { name: "the feed has only answered the first part", log: 3, feed: () => change(2, {}) },
  { name: "a file was added", log: 3, feed: () => change(3, { files: ["new"] }) },
  {
    name: "the server started a new log",
    log: 3,
    feed: (): Answer => ({ status: 200, body: { ok: true, cursor: "9.9.0", replace: true } }),
  },
])("waits for the server's list unless the saved one still holds: $name", async (now) => {
  const phone = await relaunched(
    ({ server }) => {
      server.on("POST", prefix + "listFiles", never);
      server.on("POST", prefix + "readText", titled("Fair", now.log));
      server.on("POST", prefix + "groupsFull", grouped(now.log));
      for (const log of [2, 3]) server.on("GET", feedPath(log), never);
      server.on("GET", feedPath(1), now.feed ?? never);
    },
    now.listed ?? at(1, settled()),
  );
  phone.data.resume();
  await expect.poll(() => phone.paths()).toContain(feedPath(1));
  if (now.ready) await expect.poll(() => phone.snapshot().canvases[0]?.status).toBe("ready");
  else {
    await new Promise((done) => setTimeout(done, 50));
    expect(phone.snapshot().canvases).toEqual([]);
  }
  phone.close();
  phone.data.stop();
});

it("trusts the newest answer, whichever comes first, until the feed says what changed", async () => {
  for (const [first, second] of [
    ["groupsFull", "readText"],
    ["readText", "groupsFull"],
  ] as const) {
    // The layout was read before the change, and the chats after it.
    const answers = { readText: titled("Before", 1), groupsFull: grouped(3) };
    const held = { readText: deferred<Answer>(), groupsFull: deferred<Answer>() };
    const feed = deferred<Answer>();
    const phone = await relaunched(
      ({ server }) => {
        server.on("POST", prefix + "listFiles", never);
        server.on("POST", prefix + "readText", () => held.readText.promise, titled("After", 3));
        server.on("POST", prefix + "groupsFull", () => held.groupsFull.promise);
        server.on("GET", feedPath(1), () => feed.promise);
        server.on("GET", feedPath(3), never);
      },
      at(1, settled()),
    );
    phone.data.resume();
    await expect.poll(() => phone.paths()).toContain(prefix + "readText");
    for (const name of [first, second]) {
      held[name].resolve(answers[name]);
      await new Promise((done) => setTimeout(done, 30));
      expect(phone.snapshot()).toMatchObject({ status: "loading", canvases: [] });
    }
    feed.resolve(change(3, { files: ["a"], fileListUnchanged: true }));
    await expect
      .poll(() => phone.snapshot().canvases[0])
      .toMatchObject({ status: "ready", layout: { title: "After" } });
    phone.close();
    phone.data.stop();
  }
});

it("starts over after a pause, and closes the canvas when its list then says the workspace has gone", async () => {
  const list = deferred<Answer>();
  const phone = await relaunched(
    ({ server }) => {
      server.on("POST", prefix + "listFiles", () => list.promise);
      server.on("POST", prefix + "groupsFull", grouped(3), grouped(1), grouped(3));
      server.on("GET", feedPath(1), never);
    },
    at(1, settled()),
  );
  phone.data.resume();
  await expect.poll(() => phone.data.state(views.chats).readAt).toBeDefined();
  phone.data.pause();
  phone.data.resume();
  expect(phone.snapshot().status).toBe("loading");
  await phone.data.refresh(views.chats);
  await expect.poll(() => phone.snapshot().canvases[0]?.status).toBe("ready");
  list.resolve({ status: 404 });
  await expect.poll(() => phone.snapshot().status).toBe("unavailable");
  expect(phone.snapshot()).toMatchObject({ canvases: [], drawn: [] });
  phone.close();
  phone.data.stop();
});

it("takes a saved canvas away once its folder is no longer shared, before its layout answers", async () => {
  const confirmed = deferred<Answer>();
  const phone = await relaunched(({ server }) => {
    server.on("POST", prefix + "groupsFull", () => confirmed.promise);
    server.on("POST", prefix + "readText", () => deferred<Answer>().promise);
  });
  await expect.poll(() => phone.snapshot().drawn).toEqual(drawing);
  confirmed.resolve(chats({ ...group, fileFolder: null }));
  await expect.poll(() => phone.snapshot().status).toBe("ready");
  expect(phone.snapshot().drawn.filter((entry) => entry.status === "ready")).toEqual([]);
  phone.close();
  phone.data.stop();
});

it("removes a saved canvas from screen and disk when the phone loses access", async () => {
  const phone = await relaunched(({ server }) => {
    server.on("POST", prefix + "listFiles", { status: 404 });
  });
  await expect.poll(() => phone.snapshot().status).toBe("unavailable");
  expect(phone.snapshot().drawn).toEqual([]);
  phone.close();
  await phone.rows.flush();
  phone.server.on("POST", prefix + "listFiles", () => deferred<Answer>().promise);
  const again = phone.launch();
  await again.rows.readListings(cacheScope(phone.signIn, "home")).then((saved) => {
    expect([...saved.views, ...saved.lazy]).toEqual([]);
  });
  await expect.poll(() => phone.paths().filter((p) => p.endsWith("listFiles")).length).toBe(2);
  expect(again.snapshot().drawn).toEqual([]);
  again.close();
  again.data.stop();
});

it("keeps a saved canvas through an outage, and clears it once the account signs out", async () => {
  const disk = keptDisk().cache;
  const { server } = fixture();
  const saved = { origin: server.origin, token: "tok", userId: "owner", email: "o@example.com" };
  async function launch() {
    const rows = createCacheRows(disk.launch());
    const cache = createReadCache(rows);
    const account = createAccount({
      store: memoryStore(saved).store,
      fetch: server.fetch,
      sleep: async () => {},
    });
    cache.follow(account);
    await account.restore();
    const state = account.state();
    if (state.status !== "signed-in") throw new Error("Not signed in");
    const data = createWorkspaceData({ signIn: state.signIn, workspaceId: "home", cache });
    const model = connectedCanvases(data, state.signIn);
    const close = model.subscribe(() => {});
    const end = () => {
      close();
      data.stop();
    };
    return { account, rows, model, end };
  }
  const first = await launch();
  await expect.poll(() => first.model.snapshot().canvases[0]?.status).toBe("ready");
  await first.rows.flush();
  first.end();
  disk.crash(); // Close the first launch's SQLite connection before reopening the same file.

  for (const read of ["listFiles", "groupsFull"]) server.on("POST", prefix + read, "offline");
  const out = await launch();
  await expect.poll(() => out.model.snapshot().status).toBe("error");
  expect(out.model.snapshot()).toMatchObject({ problem: "offline", canvases: [] });
  expect(out.model.snapshot().drawn).toEqual(drawing);
  expect(out.account.state().status).toBe("signed-in");

  serveSessionEnd(server);
  await out.account.signOut();
  expect(out.account.state().status).toBe("signed-out");
  expect(out.model.snapshot()).toMatchObject({ status: "unavailable", drawn: [] });
  out.end();
  await out.rows.flush();
  const left = await createCacheRows(disk.launch()).readListings(cacheScope(saved, "home"));
  expect([...left.views, ...left.lazy]).toEqual([]);
});

it("hides a deleted canvas and observes its restoration without a listing change", async () => {
  const { open, server } = fixture();
  const { model, rows } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on("POST", prefix + "readText", read({ ...layout, deleted: true }), read(layout));
  await model.refresh();
  expect(rows()).toEqual([]);
  await model.refresh();
  expect(rows()[0]).toMatchObject({ status: "ready", layout });
});

it("rejects archived, incomplete, malformed and inaccessible entries", async () => {
  const { open, server } = fixture();
  const { model, rows } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const bad = [
    op({ ok: true, path, text: "{" }),
    read(layout, "elsewhere"),
    read({ ...layout, id: crypto.randomUUID() }),
    read({ ...layout, version: 2 }),
    read({ ...layout, cards: [layout.cards[0], layout.cards[0]] }),
    read({ ...layout, cards: [{ ...layout.cards[0], view: { kind: "gallery" } }] }),
    read({ ...layout, cards: [{ ...layout.cards[0], reference: "path", bounds: undefined }] }),
    op({ ok: false, refusal: "binary" }),
    op({ ok: false, refusal: "too-large" }),
  ];
  for (const answer of bad) {
    server.on("POST", prefix + "readText", answer);
    await model.refresh();
    expect(rows()).toEqual([{ id, status: "invalid" }]);
  }
  server.on(
    "POST",
    prefix + "readText",
    op({ ok: false, reason: "unavailable" }),
    read({ ...layout, roomId: null }),
    read(layout),
  );
  await model.refresh();
  expect(rows()).toEqual([{ id, status: "missing" }]);
  await model.refresh();
  expect(rows()).toEqual([{ id, status: "room-unavailable", title: layout.title }]);
  server.on("POST", prefix + "groupsFull", chats({ ...group, archived: true }));
  await model.refresh();
  expect(rows()).toEqual([{ id, status: "room-unavailable", title: layout.title }]);
});

it("never exposes an old sign-in, stopped store or cached binding", async () => {
  const { open, server, current, cache, signIn } = fixture();
  const first = open();
  await expect.poll(() => first.rows()[0]?.status).toBe("ready");
  expect(
    cache
      .entries(cacheScope(signIn, "home"))
      .map((entry) => entry.view.id)
      .sort(),
  ).toEqual([`canvas:${id}:a`, "chats", "fileList"]);
  const observed = vi.fn();
  first.data.subscribeFeed(() => observed(first.model.snapshot().status));
  first.data.stop();
  expect(observed).toHaveBeenLastCalledWith("unavailable");
  expect(first.rows()).toEqual([]);
  const held = deferred<Answer>();
  server.on("POST", prefix + "groupsFull", () => held.promise);
  const next = open();
  expect(next.model.snapshot().status).toBe("loading");
  expect(next.rows()).toEqual([]);
  expect(nextCanvasTitle(next.model.snapshot())).toBeNull();
  held.resolve(chats(group));
  await expect.poll(() => next.rows()[0]?.status).toBe("ready");
  expect(next.data.instance).not.toBe(first.data.instance);
  current.mockReturnValue(false);
  expect(next.model.snapshot().status).toBe("unavailable");
  expect(next.rows()).toEqual([]);
});

it("drops a delayed answer after replacement or moving a marker out of its exact root folder", async () => {
  const { open, server } = fixture();
  const held = deferred<Answer>();
  server.on("POST", prefix + "readText", () => held.promise, read({ ...layout, title: "New" }));
  const { data, rows } = open();
  await expect.poll(() => server.paths()).toContain("POST " + prefix + "readText");
  server.on("POST", prefix + "listFiles", files("replacement"));
  await data.refresh(views.files);
  await expect.poll(rows).toMatchObject([{ layout: { title: "New" } }]);
  held.resolve(read(layout));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(rows()).toMatchObject([{ layout: { title: "New" } }]);
  server.on(
    "POST",
    prefix + "listFiles",
    op({
      ok: true,
      files: ["old/" + path, path + ".bak", "canvas-other/canvas.dohc.json"].map((path) => ({
        path,
        objectId: "replacement",
      })),
    }),
  );
  await data.refresh(views.files);
  expect(rows()).toEqual([]);
  expect(server.calls.filter((call) => call.path === prefix + "readText")).toHaveLength(2);
});

const feedPath = (cursor: number) => prefix + `changes?since=0.${cursor}.0&hold=${FEED_HOLD_MS}`;

it("keeps an open Room usable while the server is offline, until a refusal", async () => {
  const down = "offline";
  const { open, server } = fixture();
  const { data, model, rows, close } = open(async () => {});
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const pin = {
    workspaceId: data.workspaceId,
    instance: data.instance,
    canvasId: id,
    groupId: group.id,
    roomId: group.channelWireId,
    channelName: layout.channelName,
    canvasTitle: layout.title,
  };
  let object = "a";
  const listings = () => ({
    files: data.state(views.files),
    chats: data.state(views.chats),
    canvas: data.state(views.canvas(id, object)),
  });
  const mounted = () => roomBinding(pin, model.snapshot(), listings());
  const seen = new Set<unknown>();
  const stop = model.subscribe(() => seen.add(mounted() && "kept"));
  const drop = () => {
    for (const call of ["listFiles", "groupsFull", "readText"])
      server.on("POST", prefix + call, down);
  };

  // One canvas's own read fails, then every read, then they answer one at a time.
  server.on("POST", prefix + "readText", down);
  await data.refresh(views.canvas(id, "a"));
  expect(rows()[0]?.status).toBe("error");
  expect(mounted()).toEqual(pin);
  drop();
  await model.refresh();
  expect(model.snapshot().status).toBe("error");
  expect(mounted()).toEqual(pin);
  // A Room that isn't open yet still waits for the server.
  expect(roomBinding(pin, model.snapshot())).toBeNull();
  server.on("POST", prefix + "groupsFull", chats(group));
  await data.refresh(views.chats);
  server.on("POST", prefix + "listFiles", files());
  await data.refresh(views.files);
  server.on("POST", prefix + "readText", read(layout));
  await model.refresh();
  await expect.poll(() => model.snapshot().status).toBe("ready");
  expect(mounted()).toEqual({ ...pin, cards: layout.cards });
  expect([...seen]).toEqual(["kept"]);
  stop();

  // A refusal is an answer, whatever else fails.
  drop();
  server.on("POST", prefix + "groupsFull", { status: 403 });
  await model.refresh();
  expect(mounted()).toBeNull();
  server.on("POST", prefix + "groupsFull", chats({ ...group, archived: true }));
  await data.refresh(views.chats);
  expect(mounted()).toBeNull();

  // So is one about the canvas itself, while the file list still fails.
  server.on("POST", prefix + "groupsFull", chats(group));
  await data.refresh(views.chats);
  expect(mounted()).toEqual(pin);
  for (const answer of [
    { status: 403 },
    read({ ...layout, deleted: true }),
    read({ ...layout, roomId: "other" }),
    op({ ok: false, reason: "not-found" }),
  ]) {
    server.on("POST", prefix + "readText", answer);
    await data.refresh(views.canvas(id, "a"));
    expect(data.state(views.files).problem).not.toBeNull();
    expect(mounted()).toBeNull();
    server.on("POST", prefix + "readText", read(layout));
    await data.refresh(views.canvas(id, "a"));
    expect(mounted()).toEqual(pin);
  }

  // A replaced file whose first read goes unanswered says nothing yet.
  server.on("POST", prefix + "readText", down);
  server.on("POST", prefix + "listFiles", files("b"));
  await data.refresh(views.files);
  object = "b";
  server.on("POST", prefix + "groupsFull", down);
  await model.refresh();
  await expect.poll(() => listings().canvas.problem).not.toBeNull();
  expect(listings().canvas.value).toBeNull();
  expect(model.snapshot().status).toBe("error");
  expect(mounted()).toEqual(pin);
  close();
  data.stop();
});

const change = (cursor: number, changed: object): Answer => ({
  status: 200,
  body: { ok: true, cursor: `0.${cursor}.0`, changed },
});

it("recovers on refresh without waiting for a change in an idle home", async () => {
  const { open, server } = fixture();
  let waits = 0;
  const held = deferred<void>();
  const { model, data, rows } = open(async () => {
    if (++waits === FEED_FAILURES_SHOWN) await held.promise;
  });
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  server.on("GET", feedPath(1), { status: 503 });
  data.resume();
  await expect.poll(() => model.snapshot().status).toBe("error");
  server.on("GET", feedPath(1), () => deferred<Answer>().promise);
  server.on("GET", prefix + "changes?since=0.1.0&hold=0", change(1, {}));
  await model.refresh();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  expect(
    server
      .paths()
      .filter((path) => path.startsWith("GET "))
      .slice(-2),
  ).toEqual(["GET " + prefix + "changes?since=0.1.0&hold=0", "GET " + feedPath(1)]);
  data.stop();
  held.resolve();
});

it("shows every known placement and leaves future cards opaque", async () => {
  const { open, server } = fixture();
  const browser = {
    id: crypto.randomUUID(),
    reference: "browser",
    z: 2,
    bounds: { x: 0, y: 400, width: 540, height: 560 },
    browser: { url: "https://example.com" },
  };
  const map = { ...browser, id: crypto.randomUUID(), reference: "map", map: { zoom: 3 } };
  const newer = { ...layout, cards: [...layout.cards, browser, map] };
  server.on("POST", prefix + "readText", read(newer));
  const { rows } = open();
  await expect.poll(() => rows()[0]).toMatchObject({ status: "ready", layout: newer });
  const ready = rows()[0]!;
  expect(ready.status === "ready" && shownCards(ready.layout)).toEqual([...layout.cards, browser]);
});

it("retries the same intent after losing a reply, then only rereads until the exact marker and Room arrive", async () => {
  const { server, open, signIn } = fixture();
  const { data, close, rows } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const args = { title: "Fair", requestId: id };
  const create = canvasCreation(data, signIn, args);
  const route = prefix + "createCanvas";
  server.on("POST", route, "offline", op({ ok: true, path, objectId: "b" }));
  expect(await create()).toBe("failed");
  expect(await create()).toBe("waiting");
  server.on("POST", prefix + "listFiles", files("b"));
  server.on(
    "POST",
    prefix + "groupsFull",
    chats(),
    chats(group),
    chats({ ...group, channelWireId: createdRoomId(id) }),
  );
  expect(await create()).toBe("waiting");
  expect(await create()).toBe("waiting");
  server.on("POST", prefix + "readText", read({ ...layout, roomId: createdRoomId(id) }));
  expect(await create()).toBe("ready");
  expect(server.calls.filter((c) => c.path === route).map((c) => c.body)).toEqual([args, args]);
  close();
  data.stop();
});

it("does not follow a reply into another home", async () => {
  const { server, open, signIn, current } = fixture();
  const args = { title: "Fair", requestId: id };
  const route = prefix + "createCanvas";
  const { data, close } = open();
  const reply = deferred<Answer>();
  server.on("POST", route, () => reply.promise);
  const creating = canvasCreation(data, signIn, args)();
  await expect.poll(() => server.calls.some((c) => c.path === route)).toBe(true);
  current.mockReturnValue(false);
  reply.resolve(op({ ok: true, path, objectId: "a" }));
  expect(await creating).toBe("closed");
  close();
  data.stop();
});

it("offers to finish a phone canvas only when its Room is absent, then reuses its request", async () => {
  const { server, open, signIn } = fixture();
  const roomId = createdRoomId(id);
  const saved = { ...layout, roomId, title: "Canvas", autoTitle: "available" as const };
  const room = { ...group, channelWireId: roomId };
  server.on("POST", prefix + "readText", read(saved));
  server.on("POST", prefix + "groupsFull", chats());
  const { rows, data, model, close } = open();
  const unfinished = { id, title: saved.title, autoTitle: saved.autoTitle, status: "unfinished" };
  await expect.poll(rows).toEqual([unfinished]);
  expect(rows()).toBe(rows());
  expect(server.calls.some((c) => c.path === prefix + "createCanvas")).toBe(false);
  const locked = { ...room, fileFolder: null };
  for (const other of [
    chats({ ...room, archived: true }),
    chats(group),
    chats({ ...group, channelWireId: undefined, archived: true }),
    chats(room, room),
    chats(locked, locked),
  ]) {
    server.on("POST", prefix + "groupsFull", other);
    await model.refresh();
    expect(rows()).toEqual([{ id, status: "room-unavailable", title: "Canvas" }]);
  }
  server.on("POST", prefix + "groupsFull", chats());
  for (const marker of [layout, { ...saved, title: "bad\nname" }]) {
    server.on("POST", prefix + "readText", read(marker));
    await model.refresh();
    expect(rows()).toEqual([{ id, status: "room-unavailable", title: marker.title }]);
  }
  server.on("POST", prefix + "readText", read(saved));
  await model.refresh();
  const item = rows()[0]!;
  if (item.status !== "unfinished") throw new Error("Missing recovery action");
  server.on("POST", prefix + "groupsFull", chats(room));
  server.on("POST", prefix + "createCanvas", op({ ok: true, path, objectId: "a" }));
  expect(
    await canvasCreation(data, signIn, {
      requestId: item.id,
      title: item.title,
      autoTitle: item.autoTitle,
    })(),
  ).toBe("ready");
  expect(rows()[0]).toMatchObject({ status: "ready", id, roomId });
  expect(server.calls.find((c) => c.path === prefix + "createCanvas")?.body).toEqual({
    title: saved.title,
    autoTitle: saved.autoTitle,
    requestId: id,
  });
  close();
  data.stop();
});
