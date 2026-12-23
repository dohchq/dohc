import { print, type Layout } from "@dohc/workspace-contracts/canvas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashLinkBearer } from "./linkSecurity";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  request,
  resetOpSeq,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

// A person invited to a canvas at Edit moves and resizes the widgets open to
// them (ADR 0023). The owner's layout file stays closed to them otherwise, so
// the relay changes only the sizes and positions, in the owner's own copy.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const OWNER = "owner";
const BEN = "ben";
const WS = "workspace-canvas";
const CANVAS_ID = "11111111-2222-4333-8444-555555555555";
const CANVAS = `canvas-${CANVAS_ID}`;
const LAYOUT = `${CANVAS}/canvas.dohc.json`;
// The layout names its Room by the channel's wire id.
const ROOM_WIRE = "room-wire";
const uuid = (n: number) => `${String(n).repeat(8)}-2222-4333-8444-555555555555`;
const [PAGE, ROOM, PRIVATE, BROWSER, FUTURE, GONE] = [1, 2, 3, 4, 5, 6].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const PAGE_REF = "p".repeat(43);
const PRIVATE_REF = "q".repeat(43);
const TASKS_REF = "t".repeat(43);
const COSTS_REF = "c".repeat(43);
const at = (x: number, y = 0, width = 440, height = 320) => ({ x, y, width, height });

// Everything here but `bounds` is the owner's: the Room's link, a saved
// search and filter, a web page, and a widget from a newer dohc.
const layout = {
  version: 1,
  id: CANVAS_ID,
  title: "Shop",
  channelName: "Shop 11111111",
  roomId: ROOM_WIRE,
  cards: [
    {
      view: {
        kind: "board",
        field: PAGE,
        search: "private search",
        filters: [{ fieldId: PAGE, value: "private filter" }],
        sort: null,
      },
      id: PAGE,
      reference: PAGE_REF,
      z: 3,
      bounds: at(0),
    },
    { id: ROOM, reference: "room", z: 1, bounds: at(500, 0, 434, 610) },
    { id: PRIVATE, reference: PRIVATE_REF, z: 2, bounds: at(1000) },
    {
      id: BROWSER,
      reference: "browser",
      z: 4,
      bounds: at(1500),
      browser: { url: "https://example.org/receipt", title: "Private receipt" },
    },
    { id: FUTURE, reference: "future", z: 5, bounds: at(2000), data: { secret: "private" } },
  ],
} as unknown as Layout;
const original = print(layout);

type Move = { id: string; from: ReturnType<typeof at>; to: ReturnType<typeof at> };
type Fixture = {
  storage: SyncRelayStorage;
  h: SyncRelayHandler;
  shareId: string;
  grantId: string;
  roomShareId: string;
};

async function relay(
  options: {
    access?: string;
    content?: string;
    pageKind?: "file" | "app";
    collections?: string[];
    overrides?: HandlerOverrides;
  } = {},
): Promise<Fixture> {
  const content = options.content ?? original;
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (id) => (id === BEN ? "Ben Ortiz" : null),
    ...options.overrides,
  });
  await claimWorkspace(h, OWNER, WS);
  for (const text of [content, "plan", "salary", "name: List\n"]) await putBlob(h, OWNER, WS, text);
  const room = chatChannelCreate(ROOM_WIRE, { folderPath: CANVAS });
  await appendLog(
    h,
    OWNER,
    WS,
    [
      logOp(room.opKind, room.payload),
      moment(LAYOUT, content, { objectId: "object-layout" }),
      moment(`${CANVAS}/plan.md`, "plan", { objectId: "object-plan" }),
      moment("private/salary.md", "salary", { objectId: "object-salary" }),
      moment("Tasks/collection.yaml", "name: List\n", { objectId: "object-tasks" }),
      moment("Costs/collection.yaml", "name: List\n", { objectId: "object-costs" }),
    ],
    {
      workReferences: [
        [PAGE_REF, "object-plan", options.pageKind ?? "file"],
        [PRIVATE_REF, "object-salary", "file"],
        [TASKS_REF, "object-tasks", "file"],
        [COSTS_REF, "object-costs", "file"],
      ].map(([reference, objectId, kind]) => ({
        reference,
        target: { kind, versionId: "main", objectId },
        createdAtMs: 1,
      })),
    },
  );
  const response = await h(
    request(
      OWNER,
      `/sync/${WS}/canvas-shares`,
      jsonBody({
        canvasFolder: CANVAS,
        channelWireId: ROOM_WIRE,
        recipientEmail: `${BEN}@dohc.test`,
        subjectName: "Shop",
        access: options.access ?? "edit",
        lists: [],
        ...(options.collections && { collections: options.collections }),
      }),
    ),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const shared = (await json(response)) as Omit<Fixture, "storage" | "h">;
  return { storage, h, ...shared };
}

const send = (f: Fixture, body: unknown, as: string | null = BEN, shareId = f.shareId) =>
  f.h(request(as, `/sync/shares/${shareId}/canvas-moves`, jsonBody(body)));
const move = (f: Fixture, ...moves: Move[]) => send(f, { canvasId: CANVAS_ID, moves });
const answer = async (response: Response) => ({
  status: response.status,
  body: await json(response),
});
const code = async (response: Response) => {
  const { status, body } = await answer(response);
  return [status, body.code];
};

function saved(f: Fixture): string {
  const sha = f.storage.currentFileBlobSha256({
    workspaceId: WS,
    versionId: "main",
    path: LAYOUT,
  });
  return Buffer.from(f.storage.getBlob(WS, sha!)!).toString("utf8");
}

type Op = { originId: string; opKind: string; payload: Record<string, any> };
async function layoutMoments(f: Fixture, path = `/sync/${WS}/log?since=0&limit=500`, as = OWNER) {
  const response = await f.h(request(as, path));
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await json(response)).ops as Op[]).filter(
    (op) => op.opKind === "moment.append" && op.payload.path === LAYOUT,
  );
}

/** The owner's saved file with one widget somewhere else. */
function moved(id: string, bounds: ReturnType<typeof at>): string {
  const file = JSON.parse(original) as Layout;
  file.cards.find((card) => card.id === id)!.bounds = bounds;
  return JSON.stringify(file, null, 2) + "\n";
}

describe("a person moving widgets on a shared canvas", () => {
  it("moves and resizes a widget and leaves every other byte of the owner's layout alone", async () => {
    const f = await relay();
    const response = await move(f, { id: PAGE, from: at(0), to: at(80, 40, 600, 480) });
    expect(await answer(response)).toEqual({ status: 200, body: { ok: true } });
    const before = original.split("\n");
    const changed = saved(f)
      .split("\n")
      .flatMap((line, i) => (line === before[i] ? [] : [line.trim()]));
    expect(changed).toEqual(['"x": 80,', '"y": 40,', '"width": 600,', '"height": 480']);
  });

  it("moves the widget of a Document Collection the share includes, and only while it does", async () => {
    const content = print({
      ...layout,
      cards: [
        { id: PAGE, reference: TASKS_REF, z: 1, bounds: at(0) },
        { id: PRIVATE, reference: COSTS_REF, z: 2, bounds: at(500) },
      ],
    });
    const f = await relay({ content, collections: ["Tasks"] });
    expect((await move(f, { id: PAGE, from: at(0), to: at(80) })).status).toBe(200);
    const after = saved(f);
    expect(JSON.parse(after).cards[0].bounds).toEqual(at(80));
    const leftOut = { id: PRIVATE, from: at(500), to: at(600) };
    expect(await code(await move(f, leftOut))).toEqual([409, "stale"]);

    await appendLog(f.h, OWNER, WS, [
      moment("Elsewhere/collection.yaml", "name: List\n", {
        objectId: "object-tasks",
        operation: "rename",
        beforePath: "Tasks/collection.yaml",
        beforeContent: "name: List\n",
      }),
    ]);
    const ended = { id: PAGE, from: at(80), to: at(160) };
    expect(await code(await move(f, ended))).toEqual([409, "stale"]);
    expect(saved(f)).toBe(after);
  });

  it("writes one ordinary layout change in the owner's log, by that person", async () => {
    const f = await relay();
    await move(f, { id: PAGE, from: at(0), to: at(80) });
    const [first, second, ...rest] = await layoutMoments(f);
    expect(rest).toEqual([]);
    expect(second).toMatchObject({
      originId: `relay:canvas-move:${f.grantId}`,
      payload: {
        operation: "write",
        versionId: "main",
        objectId: "object-layout",
        beforeLatestMomentId: first!.payload.momentId,
        payloadBeforeBlobSha256: sha256(original),
        payloadAfterBlobSha256: sha256(saved(f)),
        metadata: { origin: "sync", summary: "Moved widgets" },
        authors: [{ kind: "human", humanId: BEN }],
      },
    });
  });

  it("shows the person their move by name, without the owner's hash or the grant", async () => {
    const f = await relay();
    await move(f, { id: PAGE, from: at(0), to: at(80) });
    const ops = await layoutMoments(f, `/sync/shares/${f.shareId}/log?since=0&limit=500`, BEN);
    const last = ops.at(-1)!;
    expect(last.payload.authors).toEqual([{ kind: "human", humanId: BEN, humanName: "Ben Ortiz" }]);
    const text = JSON.stringify(ops);
    for (const hidden of [f.grantId, sha256(original), sha256(saved(f)), "private"])
      expect(text).not.toContain(hidden);
    const blob = await f.h(
      request(BEN, `/sync/shares/${f.shareId}/blobs/${last.payload.payloadAfterBlobSha256}`),
    );
    const seen = JSON.parse(await blob.text()) as Layout;
    expect(seen.cards.map(({ id, bounds }) => [id, bounds.x])).toEqual([
      [PAGE, 80],
      [ROOM, 500],
      [PRIVATE, 1000],
    ]);
  });

  describe("the Room's widget", () => {
    it("moves, and still opens the same Room", async () => {
      const f = await relay();
      expect(
        (await move(f, { id: ROOM, from: at(500, 0, 434, 610), to: at(700, 9, 500, 700) })).status,
      ).toBe(200);
      expect(saved(f)).toBe(moved(ROOM, at(700, 9, 500, 700)));
      expect((JSON.parse(saved(f)) as Layout).roomId).toBe(ROOM_WIRE);
    });

    it("takes nothing about the Room from the request", async () => {
      const f = await relay();
      const good = { id: ROOM, from: at(500, 0, 434, 610), to: at(700) };
      for (const body of [
        { canvasId: CANVAS_ID, moves: [good], roomId: "other" },
        { canvasId: CANVAS_ID, moves: [good], channelName: "other" },
        { canvasId: CANVAS_ID, moves: [{ ...good, reference: PAGE_REF }] },
        { canvasId: CANVAS_ID, moves: [{ ...good, to: { ...good.to, z: 9 } }] },
      ])
        expect((await send(f, body)).status).toBe(400);
      expect(saved(f)).toBe(original);
    });

    it("stays put for a person the Room isn't open to, with the answer a missing widget gets", async () => {
      const f = await relay();
      const plain = await createShare(f.h, OWNER, WS, {
        recipientUserId: "cy",
        paths: [CANVAS],
        access: "edit",
      });
      const ask = async (id: string, from: Move["from"]) =>
        answer(
          await send(f, { canvasId: CANVAS_ID, moves: [{ id, from, to: at(9) }] }, "cy", plain),
        );
      const room = await ask(ROOM, at(500, 0, 434, 610));
      expect(room.status).toBe(409);
      expect(room).toEqual(await ask(GONE, at(500, 0, 434, 610)));
      expect(saved(f)).toBe(original);
      expect((await ask(PAGE, at(0))).status).toBe(200);
    });
  });

  it("answers the same for a hidden, unshared, missing or changed widget", async () => {
    const f = await relay();
    const answers = [];
    for (const [id, from] of [
      [BROWSER, at(1500)],
      [FUTURE, at(2000)],
      [PRIVATE, at(1000)],
      [GONE, at(0)],
      [PAGE, at(1)],
    ] as const)
      answers.push(await answer(await move(f, { id, from, to: at(9) })));
    expect(answers[0]!.status).toBe(409);
    for (const other of answers) expect(other).toEqual(answers[0]);
    expect(JSON.stringify(answers)).not.toContain(sha256(original));
    expect(saved(f)).toBe(original);
  });

  it("refuses an app the owner hasn't opened to the person, though its files are in the canvas", async () => {
    const f = await relay({ pageKind: "app" });
    expect(await code(await move(f, { id: PAGE, from: at(0), to: at(80) }))).toEqual([
      409,
      "stale",
    ]);
    expect(saved(f)).toBe(original);
  });

  it("moves all the widgets or none", async () => {
    const f = await relay();
    const page = { id: PAGE, from: at(0), to: at(80) };
    expect((await move(f, page, { id: PRIVATE, from: at(1000), to: at(9) })).status).toBe(409);
    expect(saved(f)).toBe(original);
    expect((await move(f, page, { id: ROOM, from: at(500, 0, 434, 610), to: at(9) })).status).toBe(
      200,
    );
  });

  it("keeps the owner's own rearranging, and refuses only a widget the owner moved too", async () => {
    const f = await relay();
    const mine = moved(PRIVATE, at(5000));
    await putBlob(f.h, OWNER, WS, mine);
    await appendLog(f.h, OWNER, WS, [
      moment(LAYOUT, mine, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    expect((await move(f, { id: PAGE, from: at(0), to: at(80) })).status).toBe(200);
    const cards = (JSON.parse(saved(f)) as Layout).cards;
    expect(cards.map((c) => c.bounds.x)).toEqual([80, 500, 5000, 1500, 2000]);
    expect(await code(await move(f, { id: PAGE, from: at(0), to: at(90) }))).toEqual([
      409,
      "stale",
    ]);
  });

  it("answers a repeated request without writing twice", async () => {
    const f = await relay();
    const request = { id: PAGE, from: at(0), to: at(80) };
    expect((await move(f, request)).status).toBe(200);
    expect((await move(f, request)).status).toBe(200);
    expect(await layoutMoments(f)).toHaveLength(2);
  });

  it.each(["view", "comment"])("refuses a person at %s", async (access) => {
    const f = await relay({ access });
    expect(await code(await move(f, { id: PAGE, from: at(0), to: at(80) }))).toEqual([
      403,
      "share_read_only",
    ]);
    expect(saved(f)).toBe(original);
  });

  it("refuses a link's visitors, a stranger, and a request with no account", async () => {
    const f = await relay();
    const shareId = await createShare(f.h, OWNER, WS, {
      recipientUserId: "someone",
      paths: [CANVAS],
      access: "edit",
    });
    seedLinkGrant(f.storage, {
      grantId: "link",
      shareId,
      secretHash: await hashLinkBearer("k".repeat(32), "secret"),
      access: "edit",
    });
    expect(
      seedDependentGrant(f.storage, {
        shareId,
        parentGrantId: "link",
        grantId: "visitor-grant",
        principalUserId: "visitor",
        createdAtMs: 3_000,
      }).ok,
    ).toBe(true);
    const body = { canvasId: CANVAS_ID, moves: [{ id: PAGE, from: at(0), to: at(80) }] };
    expect(await code(await send(f, body, "visitor", shareId))).toEqual([403, "share_read_only"]);
    expect((await send(f, body, "stranger")).status).toBe(404);
    expect((await send(f, body, null)).status).toBe(401);
    expect(saved(f)).toBe(original);
  });

  it("refuses once access ends, also when it ends while the request waits", async () => {
    let end: (() => Promise<void>) | undefined;
    const f = await relay({
      overrides: {
        lookupUserDisplayName: async () => {
          await end?.();
          return "Ben Ortiz";
        },
      },
    });
    end = async () => {
      end = undefined;
      const ended = await f.h(
        request(OWNER, `/sync/shares/${f.shareId}/revoke`, { method: "POST" }),
      );
      expect(ended.status, await ended.clone().text()).toBe(200);
    };
    const request1 = { id: PAGE, from: at(0), to: at(80) };
    expect((await move(f, request1)).status).toBe(404);
    expect((await move(f, request1)).status).toBe(404);
    expect(saved(f)).toBe(original);
  });

  it("refuses when access ends after the first check and before the write", async () => {
    const f = await relay();
    const { generation } = f.storage.getShareGrant(f.grantId)!;
    const writing = f.storage.commitCanvasMoves({
      shareId: f.shareId,
      grantId: f.grantId,
      grantGeneration: generation,
      userId: BEN,
      humanName: "Ben Ortiz",
      moves: { canvasId: CANVAS_ID, moves: [{ id: PAGE, from: at(0), to: at(80) }] },
      nowMs: 7_000,
      newId: () => "late",
      opensApp: () => false,
    });
    f.storage.revokeShare(f.shareId, 6_000);
    await expect(writing).rejects.toMatchObject({ statusCode: 404 });
    expect(saved(f)).toBe(original);
  });

  it("gives a workspace member the level the owner set on the canvas's folder", async () => {
    const f = await relay();
    const post = async (path: string, body: Record<string, unknown>) => {
      const response = await f.h(request(OWNER, `/sync/${WS}/members/${path}`, jsonBody(body)));
      expect(response.status, await response.clone().text()).toBe(200);
    };
    await post("invites", { email: "eve@dohc.test", workspaceName: "Shop" });
    await post("level", { level: "edit" });
    const received = (await json(await f.h(request("eve", "/sync/shares")))).received as Array<{
      shareId: string;
      selector: { kind?: string };
    }>;
    const { shareId } = received.find((share) => share.selector.kind === "workspace")!;
    const ask = async (from: number, to: number) =>
      code(
        await send(
          f,
          { canvasId: CANVAS_ID, moves: [{ id: PAGE, from: at(from), to: at(to) }] },
          "eve",
          shareId,
        ),
      );
    expect(await ask(0, 80)).toEqual([200, undefined]);
    await post("folder-rules", { folder: CANVAS, members: "view", people: [] });
    expect(await ask(80, 90)).toEqual([403, "share_read_only"]);
    expect(saved(f)).toBe(moved(PAGE, at(80)));
  });

  it("refuses a canvas outside the share, a page-only share and a removed canvas", async () => {
    const f = await relay();
    const body = { canvasId: CANVAS_ID, moves: [{ id: PAGE, from: at(0), to: at(80) }] };
    expect((await send(f, { ...body, canvasId: uuid(9) })).status).toBe(404);
    for (const paths of [[`${CANVAS}/plan.md`], [LAYOUT]]) {
      const page = await createShare(f.h, OWNER, WS, {
        recipientUserId: "dee",
        paths,
        access: "edit",
      });
      expect((await send(f, body, "dee", page)).status).toBe(404);
    }
    resetOpSeq();
    const removed = await relay({ content: print({ ...layout, deleted: true }) });
    expect((await send(removed, body)).status).toBe(404);
  });

  it("still refuses a raw change to the layout file", async () => {
    const f = await relay();
    const raw = moved(PAGE, at(80));
    const proposal = await f.h(
      request(
        BEN,
        `/sync/shares/${f.shareId}/proposals`,
        jsonBody({
          submitId: "raw",
          ops: [
            {
              basedOnPath: LAYOUT,
              basedOnBlobSha256: sha256(original),
              operation: "write",
              afterPath: LAYOUT,
              afterBlobSha256: sha256(raw),
              afterContentKind: "text",
              afterByteLength: raw.length,
              recordedAtMs: 9000,
            },
          ],
        }),
      ),
    );
    expect(proposal.status).toBeGreaterThanOrEqual(400);
    expect(saved(f)).toBe(original);
  });

  it("keeps numbers in a widget from a newer dohc exactly as the owner saved them", async () => {
    const exact = '"data": { "key": 9007199254740993, "amount": 1e400, "zero": -0 }';
    const content = original.replace(/"data": \{[^}]*\}/, exact);
    expect(content).toContain(exact);
    const f = await relay({ content });
    expect((await move(f, { id: PAGE, from: at(0), to: at(40) })).status).toBe(200);
    expect(saved(f)).toContain('"key": 9007199254740993');
    expect(saved(f)).toContain('"amount": 1e400');
    expect(saved(f)).toContain('"zero": -0');
  });

  it("moves a widget from the place its owner's file gives, however the number is written", async () => {
    const odd = "100.00000000000000000001";
    const content = original
      .replace('"x": 0,', `"x": ${odd},`)
      .replace('"x": 500,', `"x": ${odd},`);
    const f = await relay({ content });
    expect((await move(f, { id: PAGE, from: at(100), to: at(140) })).status).toBe(200);
    expect(saved(f)).toBe(content.replace(odd, "140"));
  });

  it("refuses a move that makes the layout larger than the owner's desktop accepts", async () => {
    const limit = 10 * 1024 * 1024;
    const full = original.replace('"secret": "private"', () => {
      const room = limit - Buffer.byteLength(original);
      return `"secret": "private${"x".repeat(room)}"`;
    });
    expect(Buffer.byteLength(full)).toBe(limit);
    const f = await relay({ content: full });
    const refused = await move(f, { id: PAGE, from: at(0), to: at(1_000_000) });
    expect(refused.status).toBe(413);
    expect(saved(f)).toBe(full);
    expect((await move(f, { id: PAGE, from: at(0), to: at(5) })).status).toBe(200);
  });

  it("bounds how many moves one person sends", async () => {
    const f = await relay({ overrides: { nowMs: () => 7_000 } });
    let last = 200;
    for (let n = 0; n < 61; n++)
      last = (await move(f, { id: PAGE, from: at(n), to: at(n + 1) })).status;
    expect(last).toBe(429);
  });
});
