import {
  canvasFolder,
  createdRoomId,
  marker,
  type Layout,
  type KnownCard,
  type WorkCard,
  type BrowserCard,
} from "@dohc/workspace-contracts/canvas";
import { expect, expectTypeOf, it, vi } from "vitest";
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
  function open(role: "owner" | "member" = "owner", sleep?: () => Promise<void>) {
    const data = createWorkspaceData({ signIn, workspaceId: "home", role, cache, sleep });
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

it.each([false, true])("rechecks a loading marker before Undo (moved: %s)", async (moved) => {
  const { open, server, signIn } = fixture();
  server.on("POST", prefix + "readText", withWidget());
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const pending = deferred<Answer>();
  server.on(
    "POST",
    prefix + "readText",
    () => pending.promise,
    withWidget(moved ? { ...widget, z: 12 } : widget),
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
  expect(result.status).toBe(moved ? "refused" : "removed");
  expect(server.calls.filter((call) => call.path === arrange)).toHaveLength(moved ? 0 : 1);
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

it("reads only the Groups on a return, plus what failed, and everything on a refresh", async () => {
  const { open, server } = fixture();
  const { data, model, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const reads = async (run: () => Promise<void>) => {
    const from = server.calls.length;
    await run();
    await expect.poll(() => data.state(views.canvas(id, "a")).loading).toBe(false);
    return server.calls.slice(from).map((call) => call.path.replace(prefix, ""));
  };
  expect(await reads(model.recheck)).toEqual(["groupsFull"]);
  // Sharing the Room's folder with nobody locks the canvas, and no feed reports it.
  server.on("POST", prefix + "groupsFull", chats({ ...group, fileFolder: null }), chats(group));
  await reads(model.recheck);
  expect(rows()).toEqual([{ id, status: "locked", title: layout.title }]);
  // A read already on its way can hold an answer from before the change.
  const old = deferred<Answer>();
  server.on(
    "POST",
    prefix + "groupsFull",
    () => old.promise,
    chats({ ...group, fileFolder: null }),
    chats(group),
  );
  void data.refresh(views.chats);
  await model.recheck();
  old.resolve(chats(group));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(rows()).toEqual([{ id, status: "locked", title: layout.title }]);
  server.on("POST", prefix + "readText", "offline", read(layout));
  expect(await reads(model.refresh)).toEqual(["listFiles", "groupsFull", "readText"]);
  expect(rows()[0]?.status).toBe("error");
  expect((await reads(model.recheck)).sort()).toEqual(["groupsFull", "readText"]);
  expect(rows()[0]?.status).toBe("ready");
  close();
  data.stop();
});

it("shows an unfinished canvas after its creation's reply is lost, which no feed reports", async () => {
  const { open, server, signIn } = fixture();
  server.on("POST", prefix + "listFiles", op({ ok: true, files: [] }), files());
  server.on("POST", prefix + "groupsFull", chats());
  const roomId = createdRoomId(id);
  server.on("POST", prefix + "readText", read({ ...layout, title: "Canvas", roomId }));
  const { data, model, rows, close } = open();
  await expect.poll(() => model.snapshot().status).toBe("ready");
  server.on("POST", prefix + "createCanvas", "offline");
  expect(await canvasCreation(data, signIn, { requestId: id, title: "Canvas" })()).toBe("failed");
  await expect.poll(rows).toMatchObject([{ id, status: "unfinished", title: "Canvas" }]);
  close();
  data.stop();
});

const drawing = [{ id, status: "ready", layout }];

/** A phone with the canvas saved, launched again from the same disk. */
async function relaunched(prepare?: (f: ReturnType<typeof fixture>) => void) {
  const disk = keptDisk().cache;
  const f = fixture();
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
  // The layout waits for both listings, so a tap still finds a free visit on the server.
  expect(phone.paths().sort()).toEqual([prefix + "groupsFull", prefix + "listFiles"]);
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

it("confirms a saved canvas without drawing it again, then draws an edit made elsewhere", async () => {
  const phone = await relaunched();
  await expect.poll(() => phone.snapshot().drawn).toEqual(drawing);
  const drawn = phone.snapshot().drawn[0];
  await expect.poll(() => phone.snapshot().canvases[0]?.status).toBe("ready");
  expect(phone.snapshot().drawn[0]).toBe(drawn);
  const edit = deferred<Answer>();
  phone.server.on("POST", prefix + "readText", () => edit.promise);
  phone.data.invalidate(views.canvas(id, "a"));
  expect(phone.snapshot().canvases).toEqual([{ id, status: "loading" }]);
  expect(phone.snapshot().drawn[0]).toBe(drawn);
  edit.resolve(read({ ...layout, title: "Moved" }));
  await expect.poll(() => phone.snapshot().drawn).toMatchObject([{ layout: { title: "Moved" } }]);
  phone.close();
  phone.data.stop();
});

it("reads a replaced layout again before confirming it, and never leaves one waiting", async () => {
  const { open, server } = fixture();
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const first = deferred<Answer>();
  server.on("POST", prefix + "readText", () => first.promise, read({ ...layout, title: "Now" }));
  data.invalidate(views.canvas(id, "a"));
  server.on("POST", prefix + "listFiles", files("b"));
  await data.refresh(views.files);
  first.resolve(read({ ...layout, title: "Another object" }));
  await expect.poll(rows).toMatchObject([{ objectId: "b", layout: { title: "Now" } }]);
  const back = deferred<Answer>();
  server.on("POST", prefix + "readText", () => back.promise);
  server.on("POST", prefix + "listFiles", files("a"));
  await data.refresh(views.files);
  expect(rows()).toEqual([{ id, status: "loading" }]);
  back.resolve(read(layout));
  await expect.poll(rows).toMatchObject([{ objectId: "a", layout: { title: "Fair" } }]);
  close();
  data.stop();
});

it("does not confirm a layout from a widget save's own read, which another object may have answered", async () => {
  const { open, server, signIn } = fixture();
  const { data, rows, close } = open();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const reply = deferred<Answer>();
  server.on("POST", arrange, () => reply.promise);
  const saving = changeWidget(data, signIn, add);
  await expect.poll(() => server.paths()).toContain("POST " + arrange);
  server.on("POST", prefix + "listFiles", files("b"));
  server.on("POST", prefix + "readText", read({ ...layout, title: "Another object" }));
  await data.refresh(views.files);
  reply.resolve(receipt);
  expect((await saving).status).toBe("unconfirmed");
  const back = deferred<Answer>();
  server.on("POST", prefix + "readText", () => back.promise);
  server.on("POST", prefix + "listFiles", files("a"));
  await data.refresh(views.files);
  expect(rows()).toEqual([{ id, status: "loading" }]);
  back.resolve(read(layout));
  await expect.poll(rows).toMatchObject([{ objectId: "a", layout: { title: "Fair" } }]);
  close();
  data.stop();
});

it("never tells a listener that a layout read before it listened is confirmed", async () => {
  const { open, server, signIn } = fixture();
  const { data, model, rows, close } = open();
  const told: string[] = [];
  const stop = model.subscribe(() =>
    told.push(...rows().map((row) => (row.status === "ready" ? row.objectId : row.status))),
  );
  close();
  await expect.poll(() => rows()[0]?.status).toBe("ready");
  const reply = deferred<Answer>();
  server.on("POST", arrange, () => reply.promise);
  const saving = changeWidget(data, signIn, add);
  await expect.poll(() => server.paths()).toContain("POST " + arrange);
  server.on("POST", prefix + "listFiles", files("b"));
  await data.refresh(views.files);
  await expect.poll(rows).toMatchObject([{ status: "ready", objectId: "b" }]);
  const held = deferred<Answer>();
  const reads = () => server.calls.filter((call) => call.path === prefix + "readText").length;
  const before = reads();
  server.on("POST", prefix + "readText", () => held.promise);
  reply.resolve(receipt);
  await expect.poll(reads).toBeGreaterThan(before);
  told.length = 0;
  server.on("POST", prefix + "listFiles", files("a"));
  await data.refresh(views.files);
  expect(told).toContain("loading");
  expect(told).not.toContain("a");
  held.resolve(read(layout));
  await saving;
  stop();
  data.stop();
});

it("confirms a tapped canvas first, and lets a stopped home hold nothing back", async () => {
  const list = Array.from({ length: 5 }, (_, i) => ({
    id: crypto.randomUUID(),
    objectId: "o" + i,
  }));
  const listed = op({
    ok: true,
    files: list.map((f) => ({ path: marker(f.id), objectId: f.objectId })),
  });
  const disk = keptDisk().cache;
  const { server, signIn } = fixture();
  const order: string[] = [];
  server.on("POST", prefix + "listFiles", listed);
  server.on(
    "POST",
    prefix + "groupsFull",
    chats(
      ...list.map((f) => ({
        ...group,
        id: f.id,
        channelWireId: f.id,
        fileFolder: canvasFolder(f.id),
      })),
    ),
  );
  server.on("POST", prefix + "readText", ({ body }) => {
    const { path } = body as { path: string };
    const item = list.find((f) => marker(f.id) === path)!;
    order.push(item.objectId);
    return read({ ...layout, id: item.id, roomId: item.id }, path);
  });
  const launch = (workspaceId = "home") => {
    const rows = createCacheRows(disk.launch());
    const data = createWorkspaceData({ signIn, workspaceId, cache: createReadCache(rows) });
    const model = connectedCanvases(data, signIn);
    return { data, model, rows, close: model.subscribe(() => {}) };
  };
  const ready = (from: ReturnType<typeof launch>) =>
    from.model.snapshot().canvases.filter((entry) => entry.status === "ready").length;
  const first = launch();
  await expect.poll(() => ready(first)).toBe(5);
  first.close();
  first.data.stop();
  await first.rows.flush();
  const held = deferred<Answer>();
  server.on("POST", prefix + "listFiles", () => held.promise);
  order.length = 0;
  const next = launch();
  await expect.poll(() => next.model.snapshot().drawn.length).toBe(5);
  expect(order).toEqual([]);
  next.model.confirmFirst(list[3]!.id);
  held.resolve(listed);
  await expect.poll(() => ready(next)).toBe(5);
  expect(order[0]).toBe("o3");
  expect([...order].sort()).toEqual(["o0", "o1", "o2", "o3", "o4"]);
  await next.rows.flush();
  server.on("POST", prefix + "listFiles", () => deferred<Answer>().promise);
  const stuck = launch();
  await expect.poll(() => stuck.model.snapshot().drawn.length).toBe(5);
  // A store can stop before its screen lets go of it.
  stuck.data.stop();
  server.on("POST", "/sync/other/ops/listFiles", files());
  server.on("POST", "/sync/other/ops/groupsFull", chats(group));
  server.on("POST", "/sync/other/ops/readText", read(layout));
  const other = launch("other");
  await expect.poll(() => ready(other)).toBe(1);
  for (const each of [next, stuck, other]) {
    each.close();
    each.data.stop();
  }
});

it.each([
  ["its Room is gone", "groupsFull", chats()],
  ["its Room is archived", "groupsFull", chats({ ...group, archived: true })],
  ["its folder is no longer shared", "groupsFull", chats({ ...group, fileFolder: null })],
  ["its file is gone", "listFiles", op({ ok: true, files: [] })],
])(
  "takes a saved canvas away once %s, before its layout answers",
  async (_why, listing, answer) => {
    const confirmed = deferred<Answer>();
    const phone = await relaunched(({ server }) => {
      server.on("POST", prefix + listing, () => confirmed.promise);
      server.on("POST", prefix + "readText", () => deferred<Answer>().promise);
    });
    await expect.poll(() => phone.snapshot().drawn).toEqual(drawing);
    confirmed.resolve(answer);
    await expect.poll(() => phone.snapshot().status).toBe("ready");
    expect(phone.snapshot().drawn.filter((entry) => entry.status === "ready")).toEqual([]);
    phone.close();
    phone.data.stop();
  },
);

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

it.each(["signs out", "is signed out by the server"])(
  "keeps a saved canvas through an outage, and clears it once the account %s",
  async (how) => {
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

    for (const read of ["listFiles", "groupsFull"]) server.on("POST", prefix + read, "offline");
    const out = await launch();
    await expect.poll(() => out.model.snapshot().status).toBe("error");
    expect(out.model.snapshot()).toMatchObject({ problem: "offline", canvases: [] });
    expect(out.model.snapshot().drawn).toEqual(drawing);
    expect(out.account.state().status).toBe("signed-in");

    if (how === "signs out") {
      serveSessionEnd(server);
      await out.account.signOut();
    } else {
      server.on("POST", prefix + "listFiles", { status: 401 });
      await out.model.refresh();
    }
    expect(out.account.state().status).toBe("signed-out");
    expect(out.model.snapshot()).toMatchObject({ status: "unavailable", drawn: [] });
    out.end();
    await out.rows.flush();
    const left = await createCacheRows(disk.launch()).readListings(cacheScope(saved, "home"));
    expect([...left.views, ...left.lazy]).toEqual([]);
  },
);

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

it("reserves deleted titles for restoration and waits for a failed read to recover", async () => {
  const { open, server } = fixture();
  const saved = { ...layout, title: "Canvas" };
  server.on("POST", prefix + "readText", read({ ...saved, deleted: true }), "offline", read(saved));
  const { model, rows, data, close } = open();
  const title = () => nextCanvasTitle(model.snapshot());
  expect(title()).toBeNull();
  await expect.poll(title).toBe("Canvas 2");
  expect(rows()).toEqual([]);
  expect(model.snapshot()).toBe(model.snapshot());
  await model.refresh();
  expect(rows()[0]?.status).toBe("error");
  expect(title()).toBeNull();
  await model.refresh();
  expect(rows()[0]?.status).toBe("ready");
  expect(model.snapshot().deleted).toEqual([]);
  expect(title()).toBe("Canvas 2");
  close();
  data.stop();
});

it("stops retrying a confirmed creation deleted before the phone could open it", async () => {
  const { open, server, signIn } = fixture();
  const roomId = createdRoomId(id);
  server.on("POST", prefix + "groupsFull", chats({ ...group, channelWireId: roomId }));
  server.on("POST", prefix + "listFiles", op({ ok: true, files: [] }));
  const { data, model, rows, close } = open();
  await expect.poll(() => model.snapshot().status).toBe("ready");
  const route = prefix + "createCanvas";
  server.on("POST", route, op({ ok: true, path, objectId: "a" }));
  const create = canvasCreation(data, signIn, {
    requestId: id,
    title: "Canvas",
    autoTitle: "available",
  });
  expect(await create()).toBe("waiting");
  server.on(
    "POST",
    prefix + "readText",
    read({ ...layout, title: "Canvas", roomId, deleted: true }),
  );
  server.on("POST", prefix + "listFiles", files());
  expect(await create()).toBe("occupied");
  expect(rows()).toEqual([]);
  expect(nextCanvasTitle(model.snapshot())).toBe("Canvas 2");
  expect(server.calls.filter((call) => call.path === route)).toHaveLength(1);
  close();
  data.stop();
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

it("never reads a joined home or exposes an old sign-in, stopped store or cached binding", async () => {
  const { open, server, current, cache, signIn } = fixture();
  const joined = open("member");
  await joined.model.refresh();
  expect(joined.model.snapshot()).toMatchObject({
    status: "unavailable",
    workspaceId: null,
    instance: null,
  });
  expect(server.calls).toHaveLength(0);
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

it("pauses a mounted Room for an upload refresh, never for a reset or a stale Group", async () => {
  const { open, server } = fixture();
  const { data, model, rows, close } = open();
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
  const listings = () => ({
    files: data.state(views.files),
    chats: data.state(views.chats),
    canvas: data.state(views.canvas(id, "a")),
  });
  const mounted = () => roomBinding(pin, model.snapshot(), listings());
  const markerRead = deferred<Answer>();
  server.on("POST", prefix + "readText", () => markerRead.promise, read(layout));
  data.invalidate(views.canvas(id, "a"));
  expect(mounted()).toEqual({ ...pin, revalidating: true });
  expect(
    roomBinding(pin, { ...model.snapshot(), instance: data.instance + 1 }, listings()),
  ).toBeNull();
  expect(roomBinding(pin, { ...model.snapshot(), workspaceId: "other" }, listings())).toBeNull();
  markerRead.resolve(read(layout));
  await expect.poll(mounted).toEqual(pin);
  const held = deferred<Answer>();
  server.on("POST", prefix + "listFiles", () => held.promise);
  data.invalidate(views.files);
  expect(roomBinding(pin, model.snapshot())).toBeNull();
  expect(mounted()).toEqual({ ...pin, revalidating: true });
  data.invalidate(views.chats);
  expect(mounted()).toBeNull();
  held.resolve(files());
  await expect.poll(mounted).toEqual(pin);
  const reset = deferred<Answer>();
  server.on("POST", prefix + "listFiles", () => reset.promise);
  server.on("GET", feedPath(1), {
    status: 200,
    body: { ok: true, cursor: "0.2.0", replace: true },
  });
  server.on("GET", feedPath(2), () => deferred<Answer>().promise);
  data.resume();
  await expect.poll(() => data.state(views.files).value).toBeNull();
  expect(mounted()).toBeNull();
  reset.resolve(files());
  close();
  data.stop();
});

it.each<[string, Answer]>([
  ["offline", "offline"],
  ["busy", { status: 503 }],
])("keeps an open Room usable while the server is %s, until a refusal", async (_how, down) => {
  const { open, server } = fixture();
  const { data, model, rows, close } = open("owner", async () => {});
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
  expect(mounted()).toEqual(pin);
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

it.each(["refresh", "create"])(
  "recovers on %s without waiting for a change in an idle home",
  async (action) => {
    const { open, server, signIn } = fixture();
    let waits = 0;
    const held = deferred<void>();
    const { model, data, rows } = open("owner", async () => {
      if (++waits === FEED_FAILURES_SHOWN) await held.promise;
    });
    await expect.poll(() => rows()[0]?.status).toBe("ready");
    server.on("GET", feedPath(1), { status: 503 });
    data.resume();
    await expect.poll(() => model.snapshot().status).toBe("error");
    server.on("GET", feedPath(1), () => deferred<Answer>().promise);
    server.on("GET", prefix + "changes?since=0.1.0&hold=0", change(1, {}));
    if (action === "create") {
      const roomId = createdRoomId(id);
      server.on("POST", prefix + "createCanvas", op({ ok: true, path, objectId: "a" }));
      server.on("POST", prefix + "groupsFull", chats({ ...group, channelWireId: roomId }));
      server.on("POST", prefix + "readText", read({ ...layout, roomId }));
      expect(await canvasCreation(data, signIn, { requestId: id, title: layout.title })()).toBe(
        "ready",
      );
    } else {
      await model.refresh();
    }
    await expect.poll(() => rows()[0]?.status).toBe("ready");
    expect(
      server
        .paths()
        .filter((path) => path.startsWith("GET "))
        .slice(-2),
    ).toEqual(["GET " + prefix + "changes?since=0.1.0&hold=0", "GET " + feedPath(1)]);
    data.stop();
    held.resolve();
  },
);

it("withholds a changing marker until the last feed read while a sibling Room stays usable", async () => {
  const { open, server } = fixture();
  const sibling = crypto.randomUUID();
  server.on(
    "POST",
    prefix + "listFiles",
    op({
      ok: true,
      files: [
        { path, objectId: "a" },
        { path: marker(sibling), objectId: "b" },
      ],
    }),
  );
  server.on(
    "POST",
    prefix + "groupsFull",
    chats(group, {
      ...group,
      id: "second",
      channelWireId: "other",
      fileFolder: canvasFolder(sibling),
    }),
  );
  const before = deferred<Answer>(),
    after = deferred<Answer>(),
    more = deferred<Answer>();
  let reads = 0;
  server.on("POST", prefix + "readText", ({ body }) => {
    if ((body as { path: string }).path !== path)
      return read({ ...layout, id: sibling, roomId: "other" }, marker(sibling));
    reads++;
    if (reads === 1) return read(layout);
    return reads === 2 ? before.promise : after.promise;
  });
  const { model, data, rows } = open();
  await expect.poll(() => rows().map((row) => row.status)).toEqual(["ready", "ready"]);
  const held = deferred<Answer>();
  server.on("GET", feedPath(1), change(2, { files: ["a"] }));
  server.on("GET", feedPath(2), () => more.promise);
  server.on("GET", feedPath(3), () => held.promise);
  data.resume();
  await expect.poll(() => reads).toBe(2);
  expect(model.snapshot()).toMatchObject({
    status: "ready",
    instance: data.instance,
    workspaceId: "home",
    canvases: [
      { id, status: "loading" },
      { id: sibling, status: "ready" },
    ],
  });
  more.resolve(change(3, { files: ["a"] }));
  await expect.poll(() => server.paths()).toContain("GET " + feedPath(3));
  before.resolve(read({ ...layout, title: "Superseded" }));
  await expect.poll(() => reads).toBe(3);
  expect(rows()[0]).toEqual({ id, status: "loading" });
  after.resolve(read({ ...layout, title: "Edited" }));
  await expect.poll(rows).toMatchObject([
    { id, layout: { title: "Edited" } },
    { id: sibling, status: "ready" },
  ]);
  data.stop();
});

it("bounds marker reads on initial load and feed replacement, isolating a busy marker", async () => {
  const { open, server } = fixture();
  const list = Array.from({ length: 7 }, (_, i) => ({
    id: crypto.randomUUID(),
    objectId: String(i),
  }));
  server.on(
    "POST",
    prefix + "listFiles",
    op({ ok: true, files: list.map((f) => ({ path: marker(f.id), objectId: f.objectId })) }),
  );
  server.on(
    "POST",
    prefix + "groupsFull",
    chats(
      ...list.map((f) => ({
        ...group,
        id: f.id,
        channelWireId: f.id,
        fileFolder: canvasFolder(f.id),
      })),
    ),
  );
  let active = 0,
    peak = 0;
  const held = deferred<void>();
  server.on("POST", prefix + "readText", async ({ body }) => {
    const path = (body as { path: string }).path;
    const item = list.find((f) => marker(f.id) === path)!;
    peak = Math.max(++active, peak);
    if (item === list[0]) await held.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    if (item === list[0]) return { status: 429 };
    return read({ ...layout, id: item.id, roomId: item.id }, path);
  });
  const { rows, data } = open();
  const ready = () => rows().filter((row) => row.status === "ready").length;
  await expect.poll(ready).toBe(6);
  expect(rows()[0]?.status).toBe("loading");
  held.resolve();
  await expect.poll(() => rows()[0]?.status).toBe("error");
  server.on("GET", feedPath(1), {
    status: 200,
    body: { ok: true, cursor: "0.2.0", replace: true },
  });
  server.on("GET", feedPath(2), () => deferred<Answer>().promise);
  data.resume();
  await expect
    .poll(() => server.calls.filter((call) => call.path === prefix + "readText").length)
    .toBe(14);
  await expect.poll(ready).toBe(6);
  expect(peak).toBe(2);
  data.stop();
});

it("shows every known placement and leaves future cards opaque", async () => {
  const { open, server } = fixture();
  expectTypeOf<KnownCard>().toEqualTypeOf<WorkCard | BrowserCard>();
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

it("does not create in a joined workspace or follow a reply into another home", async () => {
  const { server, open, signIn, current } = fixture();
  const member = open("member");
  const args = { title: "Fair", requestId: id };
  const route = prefix + "createCanvas";
  expect(await canvasCreation(member.data, signIn, args)()).toBe("closed");
  expect(server.calls.some((c) => c.path === route)).toBe(false);
  member.close();
  member.data.stop();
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
  for (const other of [chats({ ...room, archived: true }), chats(group), chats(room, room)]) {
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
