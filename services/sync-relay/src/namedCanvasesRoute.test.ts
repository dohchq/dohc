import { createHash } from "node:crypto";
import { TokenBucketLimiter } from "@dohc/service-http";
import type { AccountSession } from "@dohc/workspace-auth/session";
import { canvasFolder, inkPath, marker, newCanvas } from "@dohc/workspace-contracts/canvas";
import {
  BrowserCanvases,
  MAX_BROWSER_CANVAS_WIDGETS,
  MAX_BROWSER_CANVASES,
  MAX_BROWSER_LAYOUT_BYTES,
} from "@dohc/workspace-contracts/canvas-view";
import { afterEach, expect, it } from "vitest";
import { errorResponse, RelayError } from "./errors";
import { MAX_APP_PAGES } from "./namedAppsRoute";
import { createNamedCanvasesRoute, NAMED_CANVASES_PATH } from "./namedCanvasesRoute";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorages,
  jsonBody,
  moment,
  putBlob,
  request,
  resetOpSeq,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";

afterEach(() => {
  resetOpSeq();
  return closeTestStorages();
});

const ORIGIN = "https://share.test";
const EXCHANGE = "named-canvases-exchange-key-32-chars";
const ws = "home";
const ids = {
  trip: "11111111-1111-4111-8111-111111111111",
  older: "22222222-2222-4222-8222-222222222222",
  deleted: "33333333-3333-4333-8333-333333333333",
  copied: "44444444-4444-4444-8444-444444444444",
};
const refs = {
  plan: "A".repeat(43),
  env: "B".repeat(43),
  tasks: "C".repeat(43),
  table: "D".repeat(43),
  shared: "E".repeat(43),
  mine: "F".repeat(43),
  strayMarker: "G".repeat(43),
  draft: "H".repeat(43),
  thread: "I".repeat(43),
  unknown: "Z".repeat(43),
};
const PUBLISHED = "a".repeat(64);
const MEMBER_APP = "b".repeat(64);
const card = (reference: string, index: number) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  reference,
  z: index,
  bounds: { x: index * 10, y: 0, width: 400, height: 300 },
});
const layoutText = (id: string, title: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ...newCanvas(title, id), roomId: `room-${title}`, ...extra });
const tripText = layoutText(ids.trip, "Trip", {
  cards: ["room", ...Object.values(refs)].map(card),
});

async function fixture() {
  const storage = (await testStorage()) as StorageContext;
  initializeAccountDeletion(storage, "k".repeat(32));
  const h = testHandler(storage);
  await claimWorkspace(h, "ana", ws);
  const write = async (
    path: string,
    content: string,
    options: Parameters<typeof moment>[2] = {},
  ) => {
    await putBlob(h, "ana", ws, content);
    await appendLog(h, "ana", ws, [moment(path, content, options)]);
  };
  const rewrite = (path: string, objectId: string, from: string, to: string) =>
    write(path, to, { objectId, beforePath: path, beforeContent: from });
  for (const [path, objectId, versionId] of [
    ["docs/plan.md", "plan", "main"],
    ["docs/.env", "env", "main"],
    ["docs/Tasks/collection.yaml", "tasks", "main"],
    ["apps/orders/index.html", "shared", "main"],
    ["apps/private/index.html", "mine", "main"],
    ["apps/orders/old.html", "strayMarker", "main"],
    ["docs/draft.md", "draft", "draft"],
  ] as const)
    await write(path, path, { objectId, versionId });
  await write(marker(ids.trip), tripText, { objectId: "trip-layout" });
  await write(inkPath(canvasFolder(ids.trip)), "{}", { objectId: "ink" });
  await write(marker(ids.older), layoutText(ids.older, "Older"), { objectId: "older-layout" });
  await write(marker(ids.deleted), layoutText(ids.deleted, "Deleted", { deleted: true }));
  // A copied folder keeps the layout of the canvas it came from.
  await write(marker(ids.copied), layoutText(ids.trip, "Copied"));
  await appendLog(
    h,
    "ana",
    ws,
    sequenced([
      chatChannelCreate("room-Older", {
        type: "chat",
        folderPath: canvasFolder(ids.older),
        createdAtMs: 1,
      }),
      chatChannelCreate("room-Trip", {
        type: "chat",
        folderPath: canvasFolder(ids.trip),
        createdAtMs: 2,
      }),
    ]),
    { originId: "chat-device" },
  );
  const file = (objectId: string, kind = "file", versionId = "main") => ({
    kind,
    versionId,
    objectId,
  });
  const registered = await h(
    request(
      "ana",
      `/sync/${ws}/log`,
      jsonBody({
        originId: "references",
        ops: [],
        workReferences: [
          { reference: refs.plan, target: file("plan") },
          { reference: refs.env, target: file("env") },
          { reference: refs.tasks, target: file("tasks", "documentCollection") },
          { reference: refs.shared, target: file("shared", "app") },
          { reference: refs.mine, target: file("mine", "app") },
          { reference: refs.strayMarker, target: file("strayMarker", "app") },
          { reference: refs.draft, target: file("draft", "file", "draft") },
        ].map((each) => ({ ...each, createdAtMs: 1 })),
      }),
    ),
  );
  expect(registered.status, await registered.clone().text()).toBe(200);
  storage.members.invite({
    workspaceId: ws,
    actorUserId: "ana",
    workspaceName: "Home",
    email: "ben@dohc.test",
    recipientUserId: "ben",
    newMemberId: () => "member-ben",
    newGrantId: () => "grant-ben",
    newShareId: () => "share-home",
    nowMs: 1,
  });
  // The owner's app at apps/orders is published. A Member's app claims the folder of the owner's private one.
  const manifest = await putBlob(h, "ana", ws, "manifest");
  for (const [id, owner] of [
    [PUBLISHED, "ana"],
    [MEMBER_APP, "ben"],
  ] as const)
    storage.db
      .prepare(
        `INSERT INTO sync_relay_app_publications (
           publication_id, workspace_id, share_id, grant_id, grant_generation,
           owner_user_id, manifest_sha256, created_at_ms, active, authority_revision, audience
         ) VALUES (?, ?, 'share-home', NULL, NULL, ?, ?, 10, 1, 1, 'workspace')`,
      )
      .run(id, ws, owner, manifest);
  storage.db
    .prepare("INSERT INTO sync_relay_member_apps VALUES (?, ?, 'ben', 'member', 'orders', 10)")
    .run(MEMBER_APP, ws);
  const served: Record<string, string> = {
    [PUBLISHED]: "apps/orders",
    [MEMBER_APP]: "apps/private",
  };

  /** Puts a file on main without a push, for the shapes a client would never send. */
  const place = (path: string, content: string, byteLength = content.length) => {
    const sha = createHash("sha256").update(content).digest("hex");
    storage.db
      .prepare(
        "INSERT OR IGNORE INTO sync_relay_blobs (workspace_id, sha256, byte_length, content) VALUES (?, ?, ?, ?)",
      )
      .run(ws, sha, byteLength, Buffer.from(content));
    storage.db
      .prepare(
        `INSERT INTO sync_relay_current_files
         SELECT workspace_id, version_id, ?, ?, 'text', state_relay_seq
           FROM sync_relay_current_files WHERE workspace_id = ? AND path = ?`,
      )
      .run(path, sha, ws, marker(ids.trip));
  };
  const register = (reference: string, target: Record<string, unknown>) =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_work_references
           (reference, workspace_id, target_json, created_at_ms, registered_by) VALUES (?, ?, ?, 1, 'ana')`,
      )
      .run(reference, ws, JSON.stringify(target));

  // Runs once, after the request is admitted and before its session is checked again.
  const tables: string[][] = [];
  let duringWait: (() => unknown) | undefined;
  let checks = 0;
  const route = createNamedCanvasesRoute({
    storage,
    datasetHost: {
      servedPublication: (_auth, id) => {
        if (!served[id]) throw new RelayError("not_found", "unreachable");
        return {
          candidate: { appRoot: served[id], versionId: "main", capabilities: [] },
          local: false,
          member: undefined,
        } as never;
      },
    },
    collections: {
      canvasTable: (...args) => {
        tables.push(args);
        return args[3] === "gone" ? null : "Budget";
      },
    },
    resolveAccountSession: async (req) => {
      checks += 1;
      if (checks > 1) {
        const run = duringWait;
        duringWait = undefined;
        await run?.();
      }
      const raw = req.headers.get("cookie")?.replace(/^session=/, "") ?? "";
      const [userId, sessionId, clientKind] = raw.split(":");
      if (!sessionId || ended.has(sessionId)) throw new Error("signed out");
      return { userId, sessionId, clientKind, expiresAtMs: 100_000 } as AccountSession;
    },
    publicOrigin: ORIGIN,
    hasExchangeKey: (req) => req.headers.get("x-dohc-relay-exchange-key") === EXCHANGE,
    limiter: new TokenBucketLimiter(50, 50, 100),
    nowMs: () => 50,
  });
  const ended = new Set<string>();
  const call = async (
    body: unknown = { workspaceId: ws },
    options: { as?: string; headers?: Record<string, string | null>; wait?: () => unknown } = {},
  ) => {
    checks = 0;
    duringWait = options.wait;
    const headers = new Headers({
      cookie: `session=${options.as ?? "ana:s1:browser"}`,
      origin: ORIGIN,
      "x-dohc-relay-exchange-key": EXCHANGE,
      "content-type": "application/json",
    });
    for (const [name, value] of Object.entries(options.headers ?? {}))
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    const response = await route(
      new Request(`http://relay.test${NAMED_CANVASES_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    ).catch((error: unknown) => errorResponse(error));
    return { status: response.status, text: await response.text() };
  };
  const open = async (...args: Parameters<typeof call>) => {
    const { status, text } = await call(...args);
    expect(status, text).toBe(200);
    return BrowserCanvases.parse(JSON.parse(text));
  };
  return { storage, h, write, rewrite, place, register, tables, call, open, served, ended };
}

it("opens the newest canvas and says where each of its widgets opens", async () => {
  const { open, storage } = await fixture();
  const answer = await open();
  expect(answer).toMatchObject({ userId: "ana", workspaceId: ws });
  expect(answer.canvases).toEqual([
    { id: ids.trip, title: "Trip", status: "ready" },
    { id: ids.older, title: "Older", status: "ready" },
    { id: ids.copied, status: "unreadable" },
  ]);
  expect(answer.cursor).toBe(storage.shareLogHead(ws));
  const { canvas } = answer;
  expect(canvas).toMatchObject({
    objectId: "trip-layout",
    hasDrawing: true,
    room: { channelWireId: "room-Trip" },
    layout: { id: ids.trip, title: "Trip" },
  });
  const unavailable = { kind: "unavailable" };
  expect(canvas!.references).toEqual({
    [refs.plan]: {
      kind: "file",
      path: "docs/plan.md",
      objectId: "plan",
      blobSha256: expect.stringMatching(/^[a-f\d]{64}$/),
      contentKind: "text",
    },
    [refs.env]: unavailable,
    [refs.tasks]: { kind: "documentCollection", path: "docs/Tasks" },
    [refs.table]: unavailable,
    [refs.shared]: { kind: "app", name: "orders", url: `/s/apps/${ws}/${PUBLISHED}` },
    // A Member's app claims this folder. The owner's own app there is private, so it has no address.
    [refs.mine]: { kind: "app", name: "private", url: null },
    // Not an app's marker file, though it sits in a published app's folder.
    [refs.strayMarker]: unavailable,
    [refs.draft]: unavailable,
    [refs.thread]: unavailable,
    [refs.unknown]: unavailable,
  });
});

it("keeps showing a file after a conflicting change to it is refused", async () => {
  const { storage, write, rewrite, open } = await fixture();
  const plan = async () => (await open()).canvas!.references[refs.plan];
  await rewrite("docs/plan.md", "plan", "docs/plan.md", "saved first");
  const saved = await plan();
  expect(saved).toMatchObject({ kind: "file", path: "docs/plan.md" });
  const newest = () =>
    storage.objectMoment({ workspaceId: ws, versionId: "main", objectId: "plan" })!.momentId;
  const before = newest();
  await write("docs/plan.md", "from a device that never saw it", { objectId: "plan" });
  // The refused save is still the newest entry in the file's history.
  expect(newest()).not.toBe(before);
  expect(await plan()).toEqual(saved);
});

it("never brings back the other copy of a file two devices renamed, once it is deleted", async () => {
  const { write, open } = await fixture();
  const plan = async () => (await open()).canvas!.references[refs.plan];
  for (const path of ["docs/first.md", "docs/second.md"])
    await write(path, "docs/plan.md", {
      objectId: "plan",
      operation: "rename",
      beforePath: "docs/plan.md",
      beforeContent: "docs/plan.md",
    });
  expect(await plan()).toMatchObject({ path: "docs/second.md" });
  await write("docs/second.md", "docs/plan.md", {
    objectId: "plan",
    operation: "delete",
    beforePath: "docs/second.md",
    beforeContent: "docs/plan.md",
  });
  expect(await plan()).toEqual({ kind: "unavailable" });
});

it("never brings back the other copy of a file two devices renamed, once another file takes its place", async () => {
  const { write, open } = await fixture();
  const plan = async () => (await open()).canvas!.references[refs.plan];
  const rename = (path: string, beforePath: string) =>
    write(path, "docs/plan.md", {
      objectId: "plan",
      operation: "rename",
      beforePath,
      beforeContent: "docs/plan.md",
    });
  await rename("docs/first.md", "docs/plan.md");
  await rename("docs/second.md", "docs/plan.md");
  // Refused, because the second name is taken.
  await rename("docs/second.md", "docs/first.md");
  const save = (objectId: string, beforeContent: string, content: string) =>
    write("docs/second.md", content, { objectId, beforePath: "docs/second.md", beforeContent });
  await save("plan", "docs/plan.md", "final");
  expect(await plan()).toMatchObject({ path: "docs/second.md" });
  // An offline device's save of a deleted file that had the same name and text.
  await save("deleted-file", "final", "other");
  expect(await plan()).toEqual({ kind: "unavailable" });
});

it("never brings back a file moved to a private name", async () => {
  const { write, open } = await fixture();
  const plan = async () => (await open()).canvas!.references[refs.plan];
  const change = (path: string, operation: "rename" | "delete", beforePath: string) =>
    write(path, "docs/plan.md", {
      objectId: "plan",
      operation,
      beforePath,
      beforeContent: "docs/plan.md",
    });
  for (const [path, operation, beforePath] of [
    ["docs/.env.plan", "rename", "docs/plan.md"],
    ["docs/again.md", "rename", "docs/.env.plan"],
    ["docs/.env.plan", "delete", "docs/.env.plan"],
  ] as const) {
    await change(path, operation, beforePath);
    expect(await plan(), `${operation} ${path}`).toEqual({ kind: "unavailable" });
  }
});

it("opens the canvas it is asked for, and none when that one can't open", async () => {
  const { open } = await fixture();
  expect((await open({ workspaceId: ws, canvasId: ids.older })).canvas).toMatchObject({
    layout: { title: "Older" },
    hasDrawing: false,
    room: { channelWireId: "room-Older" },
    references: {},
  });
  for (const canvasId of [ids.deleted, ids.copied, crypto.randomUUID()]) {
    const answer = await open({ workspaceId: ws, canvasId });
    expect(answer.canvas, canvasId).toBeNull();
    expect(answer.canvases).toHaveLength(3);
  }
});

it("names no Room unless it is this canvas's own chat", async () => {
  const { h, rewrite, open } = await fixture();
  await appendLog(
    h,
    "ana",
    ws,
    sequenced([chatChannelCreate("posts", { type: "posts", folderPath: canvasFolder(ids.older) })]),
    { originId: "chat-device-2" },
  );
  let from = layoutText(ids.older, "Older");
  for (const roomId of ["room-Trip", "posts", "missing", null]) {
    const to = layoutText(ids.older, "Older", { roomId });
    await rewrite(marker(ids.older), "older-layout", from, to);
    from = to;
    const { canvas } = await open({ workspaceId: ws, canvasId: ids.older });
    expect(canvas, String(roomId)).toMatchObject({ layout: { roomId }, room: null });
  }
});

it("answers from one read, taken after the session is checked again", async () => {
  const { storage, write, rewrite, open, served } = await fixture();
  const moved = await open(undefined, {
    wait: async () => {
      await write("docs/.env.plan", "docs/plan.md", {
        objectId: "plan",
        operation: "rename",
        beforePath: "docs/plan.md",
        beforeContent: "docs/plan.md",
      });
      delete served[PUBLISHED];
    },
  });
  expect(moved.canvas!.references[refs.plan]).toEqual({ kind: "unavailable" });
  expect(moved.canvas!.references[refs.shared]).toMatchObject({ kind: "app", url: null });
  expect(moved.cursor).toBe(storage.shareLogHead(ws));

  const edited = await open(undefined, {
    wait: () =>
      rewrite(
        marker(ids.trip),
        "trip-layout",
        tripText,
        layoutText(ids.trip, "Trip", { title: "Lisbon" }),
      ),
  });
  expect(edited.canvas).toMatchObject({ layout: { title: "Lisbon" }, references: {} });
  expect(edited.cursor).toBe(storage.shareLogHead(ws));
});

it("names a list's table, once however many widgets show it, and never one record", async () => {
  const { rewrite, register, tables, open } = await fixture();
  const list = { kind: "transactionalCollection", datasetId: "budget", tableId: "costs" };
  const [gone, record] = ["J".repeat(43), "K".repeat(43)];
  register(refs.table, list);
  register(gone, { ...list, tableId: "gone" });
  register(record, { ...list, kind: "transactionalRecord", recordId: "row-1" });
  await rewrite(
    marker(ids.trip),
    "trip-layout",
    tripText,
    layoutText(ids.trip, "Trip", {
      cards: [refs.table, refs.table, refs.table, gone, record].map(card),
    }),
  );
  const { canvas } = await open();
  expect(canvas!.layout.cards).toHaveLength(5);
  expect(canvas!.references).toEqual({
    [refs.table]: {
      kind: "collection",
      datasetId: "budget",
      tableId: "costs",
      name: "Budget",
    },
    [gone]: { kind: "unavailable" },
    [record]: { kind: "unavailable" },
  });
  expect(tables).toEqual([
    ["ana", ws, "budget", "costs"],
    ["ana", ws, "budget", "gone"],
  ]);
});

it("opens the first widgets of a canvas with too many, and leaves the rest closed", async () => {
  const { rewrite, register, open } = await fixture();
  const many = Array.from({ length: MAX_BROWSER_CANVAS_WIDGETS + 1 }, (_, index) =>
    String(index).padStart(43, "0"),
  );
  many.forEach((reference, index) =>
    register(reference, {
      kind: "transactionalCollection",
      datasetId: "budget",
      tableId: `table-${index}`,
    }),
  );
  await rewrite(
    marker(ids.trip),
    "trip-layout",
    tripText,
    layoutText(ids.trip, "Trip", { cards: many.map(card) }),
  );
  const { canvas } = await open();
  expect(Object.keys(canvas!.references)).toHaveLength(many.length);
  expect(canvas!.references[many.at(-2)!]).toMatchObject({ kind: "collection" });
  expect(canvas!.references[many.at(-1)!]).toEqual({ kind: "unavailable" });
});

it("keeps the canvas when one widget's work is unusable", async () => {
  const { storage, open } = await fixture();
  // Longer than a browser takes, though the server holds it.
  const path = `${"d/".repeat(600)}collection.yaml`;
  const fileOf = storage.currentObjectFile.bind(storage);
  storage.currentObjectFile = (input) =>
    input.objectId === "tasks"
      ? { path, blobSha256: "a".repeat(64), contentKind: "text" }
      : fileOf(input);
  const { canvas } = await open();
  expect(canvas!.references[refs.tasks]).toEqual({ kind: "unavailable" });
  expect(canvas!.references[refs.plan]).toMatchObject({ kind: "file" });
});

it("leaves out work from before the server's history was reset", async () => {
  const { storage, open } = await fixture();
  const floor = storage.db
    .prepare("SELECT state_relay_seq AS seq FROM sync_relay_current_files WHERE path = ?")
    .get("apps/orders/index.html")!.seq as number;
  storage.getEpochLogFloor = () => floor;
  const { canvas, epochLogFloor } = await open();
  expect(epochLogFloor).toBe(floor);
  for (const reference of [refs.plan, refs.tasks, refs.shared])
    expect(canvas!.references[reference]).toEqual({ kind: "unavailable" });
  expect(canvas!.references[refs.mine]).toMatchObject({ kind: "app" });
  storage.getEpochLogFloor = () => Number.MAX_SAFE_INTEGER;
  expect(await open()).toMatchObject({ canvases: [], canvas: null });
});

it("gives a folder published twice no address, however far apart the two are", async () => {
  const { storage, served, open } = await fixture();
  const publish = (publicationId: string) =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_app_publications (
           publication_id, workspace_id, share_id, grant_id, grant_generation,
           owner_user_id, manifest_sha256, created_at_ms, active, authority_revision, audience
         ) SELECT ?, workspace_id, share_id, grant_id, grant_generation,
           owner_user_id, manifest_sha256, 11, active, authority_revision, audience
           FROM sync_relay_app_publications WHERE publication_id = ?`,
      )
      .run(publicationId, PUBLISHED);
  const address = async () => {
    const shared = (await open()).canvas!.references[refs.shared];
    return shared?.kind === "app" ? shared.url : shared;
  };
  const again = "f".repeat(64);
  publish(again);
  served[again] = "apps/orders";
  expect(await address()).toBeNull();

  // As many as it reads, then one more: a second copy could be past the last page.
  storage.db.prepare("DELETE FROM sync_relay_app_publications WHERE publication_id = ?").run(again);
  delete served[again];
  storage.tx(() => {
    for (let index = 1; index < MAX_APP_PAGES * 25; index += 1)
      publish(`c${index.toString(16).padStart(63, "0")}`);
  });
  expect(await address()).toBe(`/s/apps/${ws}/${PUBLISHED}`);
  publish(again);
  served[again] = "apps/orders";
  expect(await address()).toBeNull();
});

it("looks up only the Rooms its canvases name, each from its earliest create", async () => {
  const { h, storage, open } = await fixture();
  const before = await open();
  await appendLog(
    h,
    "ana",
    ws,
    sequenced([
      chatChannelCreate("room-Trip", { type: "posts", folderPath: "elsewhere", createdAtMs: 9 }),
      chatChannelCreate("unrelated", { type: "chat", folderPath: canvasFolder(ids.trip) }),
    ]),
    { originId: "chat-device-3" },
  );
  const looked: unknown[] = [];
  const prepare = storage.db.prepare.bind(storage.db);
  storage.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("chat.channel.create")) return statement;
    return {
      ...statement,
      get: (...params: unknown[]) => {
        looked.push(params[1]);
        return statement.get(...(params as never[]));
      },
      all: () => expect.unreachable("read every channel"),
      iterate: () => expect.unreachable("read every channel"),
    };
  }) as never;
  const after = await open();
  expect(after).toEqual({ ...before, cursor: after.cursor });
  expect(looked.sort()).toEqual(["room-Older", "room-Trip"]);
});

it("skips a canvas it can name but not read, and opens the next", async () => {
  const { rewrite, open } = await fixture();
  await rewrite(
    marker(ids.trip),
    "trip-layout",
    tripText,
    layoutText(ids.trip, "Trip", { cards: [{ id: "not-a-widget" }] }),
  );
  const answer = await open();
  expect(answer.canvas).toMatchObject({ layout: { title: "Older" } });
  expect(answer.canvases[0]).toEqual({ id: ids.trip, status: "unreadable" });
});

it("ignores folders that only look like canvases, but counts them toward its limit", async () => {
  const { storage, place, call, open } = await fixture();
  const before = await open();
  const odd = (index: number) =>
    `canvas-00000000-0000-0000-0000-${index.toString(16).padStart(12, "0")}/canvas.dohc.json`;
  // Four canvases are there already, so this fills the limit exactly.
  storage.tx(() => {
    for (let index = 1; index <= MAX_BROWSER_CANVASES - 4; index += 1) place(odd(index), "{}");
  });
  expect(await open()).toEqual(before);
  place(odd(MAX_BROWSER_CANVASES), "{}");
  // Refusing stops at the first file past the limit, however many more there are.
  const prepare = storage.db.prepare.bind(storage.db);
  const reads: string[] = [];
  storage.db.prepare = (sql: string) => {
    if (sql.includes("canvas.dohc.json")) reads.push(sql);
    return prepare(sql);
  };
  const { status, text } = await call();
  expect(reads).toEqual([expect.stringMatching(/LIMIT \?$/)]);
  expect(status).toBe(413);
  expect(text).toContain(`${MAX_BROWSER_CANVASES} canvases`);
  expect(text).toContain(`This home has at least ${MAX_BROWSER_CANVASES + 1}.`);
});

it("refuses a home whose layouts together are too large to read", async () => {
  const { place, call } = await fixture();
  place(marker(crypto.randomUUID()), "large", MAX_BROWSER_LAYOUT_BYTES);
  const { status, text } = await call();
  expect(status).toBe(413);
  expect(text).toContain(`${MAX_BROWSER_LAYOUT_BYTES} bytes`);
});

it("answers nothing once the session ends or the account is fenced before the read", async () => {
  const { storage, call, ended } = await fixture();
  expect((await call(undefined, { wait: () => ended.add("s1") })).status).toBe(404);
  const wait = () => fenceAccount(storage, "k".repeat(32), "ana", "ana@dohc.test");
  expect((await call(undefined, { as: "ana:s2:browser", wait })).status).toBe(404);
});

it("gives everyone else, and every other kind of request, the same 404", async () => {
  const { storage, call } = await fixture();
  storage.workspaces.claim({
    workspaceId: "intake",
    ownerUserId: "ana",
    createdAtMs: 1,
    intake: { datasetId: "requests", revisionSha256: "c".repeat(64) },
  });
  const missing = await call({ workspaceId: "nowhere" });
  expect(missing.status).toBe(404);
  const home = { workspaceId: ws };
  for (const [name, body, options] of [
    ["a Member", home, { as: "ben:s1:browser" }],
    ["a stranger", home, { as: "cara:s1:browser" }],
    ["a phone session", home, { as: "ana:s1:phone" }],
    ["a desktop session", home, { as: "ana:s1:desktop" }],
    ["an intake workspace", { workspaceId: "intake" }, {}],
    ["an invitation", { grantId: "grant-ben" }, { as: "ben:s1:browser" }],
    ["an extra field", { ...home, references: [refs.plan] }, {}],
    ["a malformed canvas ID", { ...home, canvasId: "../docs" }, {}],
    ["no cookie", home, { headers: { cookie: null } }],
    ["a bearer token", home, { headers: { authorization: "Bearer x" } }],
    ["another origin", home, { headers: { origin: "https://evil.test" } }],
    ["no exchange key", home, { headers: { "x-dohc-relay-exchange-key": null } }],
  ] as const)
    expect(await call(body, options), name).toEqual(missing);
});
