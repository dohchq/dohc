import { TokenBucketLimiter } from "@dohc/service-http";
import type { AccountSession } from "@dohc/workspace-auth/session";
import { canvasFolder, inkPath, marker, newCanvas } from "@dohc/workspace-contracts/canvas";
import { BrowserCanvases, MAX_BROWSER_LAYOUT_BYTES } from "@dohc/workspace-contracts/canvas-view";
import { afterEach, expect, it } from "vitest";
import { errorResponse } from "./errors";
import { createNamedCanvasesRoute, NAMED_CANVASES_PATH } from "./namedCanvasesRoute";
import type { PhoneCollections } from "./phoneCollections";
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
  const register = (reference: string, target: Record<string, unknown>) =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_work_references
           (reference, workspace_id, target_json, created_at_ms, registered_by) VALUES (?, ?, ?, 1, 'ana')`,
      )
      .run(reference, ws, JSON.stringify(target));

  // Runs once, after the request is admitted and before its session is checked again.
  const tables: Array<Parameters<PhoneCollections["canvasTable"]>> = [];
  let duringWait: (() => unknown) | undefined;
  let checks = 0;
  const route = createNamedCanvasesRoute({
    storage,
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
  return { storage, write, rewrite, register, tables, call, open, ended };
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
    // The owner's browser links no app: an app is published for links, not opened here.
    [refs.shared]: { kind: "app", name: "orders", url: null },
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
    storage.objectMoment({
      workspaceId: ws,
      versionId: "main",
      objectId: "plan",
      orRefused: true,
    })!.momentId;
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

it("refuses a home whose layouts together are too large to read", async () => {
  const { storage, call } = await fixture();
  // Rows straight into storage, for a size a client could never push.
  storage.db
    .prepare(
      "INSERT INTO sync_relay_blobs (workspace_id, sha256, byte_length, content) VALUES (?, 'large', ?, ?)",
    )
    .run(ws, MAX_BROWSER_LAYOUT_BYTES, Buffer.from("large"));
  storage.db
    .prepare(
      `INSERT INTO sync_relay_current_files
       SELECT workspace_id, version_id, ?, 'large', 'text', state_relay_seq
         FROM sync_relay_current_files WHERE workspace_id = ? AND path = ?`,
    )
    .run(marker(crypto.randomUUID()), ws, marker(ids.trip));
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
