import { createdRoomId, marker } from "@dohc/workspace-contracts/canvas";
import { describe, expect, it, vi } from "vitest";
import { createSampleWorkspace, sampleChatOps, sampleScope } from "../conversation/sample";
import { LIVE_PAGE, OBJECT_ID } from "../pages/sample";
import { fileWriteOperations } from "../server/fileWrites";
import { additions, changes, place, placedAll, shifted } from "./arrangement";
import { createSampleClient } from "../server/sample";
import { views } from "../server/workspaceData";
import { readChats, readWorkReferences } from "../server/workspaceReads";
import { canvasCreation } from "./connected/create";
import { connectedCanvases, shownCards } from "./connected/model";
import { canvasSources } from "./sources/sources";
import { sampleCanvases, sampleCanvasOps } from "./sample";
import { widgetChanges } from "./sources/changes";

describe("sample canvas launch", () => {
  it.each([null, "canvas-empty"])(
    "creates and reopens the same canvas and Room in %s",
    async (demo) => {
      const data = createSampleWorkspace(demo);
      const client = createSampleClient(sampleScope.origin, data.ops);
      const signIn = { client, isCurrent: () => true };
      const inventory = connectedCanvases(data, signIn);
      const changed = vi.fn();
      const stop = inventory.subscribe(changed);
      const count = demo ? 0 : sampleCanvases.length;
      expect(inventory.snapshot().canvases).toHaveLength(count);
      changed.mockClear();
      const requestId = crypto.randomUUID();
      const input = { requestId, title: "Canvas", autoTitle: "available" as const };
      expect(await canvasCreation(data, signIn, input)()).toBe("ready");
      expect(changed).toHaveBeenCalled();
      expect(await canvasCreation(data, signIn, input)()).toBe("ready");
      const entries = inventory.snapshot().canvases;
      expect(entries).toHaveLength(count + 1);
      const saved = entries.at(-1)!;
      if (saved.status !== "ready") throw new Error("Missing canvas");
      expect(saved.layout).toMatchObject({
        title: "Canvas",
        autoTitle: "available",
        id: requestId,
        cards: [{ reference: "room" }],
      });
      expect(saved.roomId).toBe(createdRoomId(requestId));
      const groups = await readChats(client, data.workspaceId, new AbortController().signal);
      expect(groups.value.filter((g) => g.channelWireId === saved.roomId)).toMatchObject([
        { id: saved.groupId },
      ]);
      expect(data.state(views.stream(saved.groupId)).value).toMatchObject({
        kind: "stream",
        items: [],
      });
      expect(data.state(views.lanes(saved.groupId)).value).toMatchObject({
        canSend: true,
        canPost: false,
      });
      stop();
    },
  );

  it("saves a first drawing without widgets and keeps one copy on retry", async () => {
    const data = createSampleWorkspace("canvas-empty");
    const client = createSampleClient(sampleScope.origin, data.ops);
    const signIn = { client, isCurrent: () => true };
    const id = crypto.randomUUID();
    await canvasCreation(data, signIn, { requestId: id, title: "Route" })();
    const ready = connectedCanvases(data, signIn).snapshot().canvases[0]!;
    if (ready.status !== "ready") throw Error(ready.status);
    const target = {
      id,
      roomId: ready.roomId,
      objectId: ready.objectId,
      channelName: ready.layout.channelName,
    };
    const phone = fileWriteOperations(client, data.workspaceId);
    expect(
      await phone.arrangeCanvas({
        ...target,
        requestId: crypto.randomUUID(),
        changes: shownCards(ready.layout).map((before) => ({ before, to: null })),
      }),
    ).toMatchObject({ ok: true });
    const input = {
      ...target,
      requestId: crypto.randomUUID(),
      drawingId: null,
      strokes: [
        {
          id: crypto.randomUUID(),
          points: [
            { x: -3, y: 10 },
            { x: 2, y: 8 },
          ],
        },
      ],
    };
    const saved = await phone.drawCanvas(input);
    if (!saved.ok) throw Error(saved.reason);
    expect(await phone.drawCanvas(input)).toEqual(saved);
    expect(data.state(views.files).value?.filter((f) => f.path === saved.path)).toHaveLength(1);
    expect(data.state(views.sketch(saved.path)).value).toMatchObject({
      objectId: saved.objectId,
      elements: [
        {
          type: "line",
          x: -3,
          y: 10,
          points: [
            [0, 0],
            [5, -2],
          ],
        },
      ],
    });
  });

  it("adds, moves, reopens and removes a widget without removing its file", async () => {
    const data = createSampleWorkspace("canvas-empty");
    const client = createSampleClient(sampleScope.origin, data.ops);
    const signIn = { client, isCurrent: () => true };
    const id = crypto.randomUUID();
    expect(
      await canvasCreation(data, signIn, {
        requestId: id,
        title: "Canvas",
        autoTitle: "available",
      })(),
    ).toBe("ready");
    const read = () => {
      const canvas = connectedCanvases(data, signIn).snapshot().canvases[0]!;
      if (canvas.status !== "ready") throw new Error(canvas.status);
      return canvas;
    };
    const { layout, roomId, objectId } = read();
    const before = shownCards(layout);
    const card = place(
      before,
      {
        source: { kind: "file", objectId: OBJECT_ID, path: LIVE_PAGE },
        display: { kind: "page", name: "Packing" },
      },
      crypto.randomUUID(),
    );
    const moved = shifted([...before, card], card.id, 16, -4);
    const writes = fileWriteOperations(client, data.workspaceId);
    const identity = { id, roomId, objectId, channelName: layout.channelName };
    const body = {
      ...identity,
      requestId: crypto.randomUUID(),
      changes: changes(before, moved),
      additions: additions(moved),
    };
    const saved = await writes.arrangeCanvas(body);
    expect(saved).toMatchObject({ ok: true, insertedCard: read().layout.cards[1] });
    const replay = await writes.arrangeCanvas(body);
    expect(replay).toMatchObject({ ok: true });
    expect(replay).not.toHaveProperty("insertedCard");
    const other = { ...card, id: crypto.randomUUID() };
    const concurrent = additions(shifted([...before, other], other.id, 160, 0));
    const skipped = await writes.arrangeCanvas({
      ...body,
      requestId: crypto.randomUUID(),
      additions: concurrent,
    });
    expect(skipped).toMatchObject({ ok: true });
    expect(skipped).not.toHaveProperty("insertedCard");
    const reopened = shownCards(read().layout);
    expect(placedAll(reopened, body.additions)).toBe(true);
    expect(placedAll(reopened, concurrent)).toBe(false);
    expect(reopened).toHaveLength(2);
    expect(reopened[1]).toMatchObject({
      id: card.id,
      bounds: moved[1]!.bounds,
      reference: sampleCanvases[0]!.layout.cards[1]!.reference,
    });
    expect(
      await writes.arrangeCanvas({
        ...identity,
        requestId: crypto.randomUUID(),
        changes: changes(reopened, before),
      }),
    ).toMatchObject({ ok: true });
    expect(read().layout.cards).toEqual(before);
    expect(data.state(views.files).value).toContainEqual({
      path: LIVE_PAGE,
      objectId: OBJECT_ID,
      page: true,
    });
  });

  it("opens separate chat-only Rooms through the same Group identities as the server", async () => {
    const data = createSampleWorkspace(null);
    const server = createSampleClient(sampleScope.origin, sampleChatOps(null));
    const groups = await readChats(server, data.workspaceId, new AbortController().signal);
    const inventory = connectedCanvases(data, { isCurrent: () => true });
    const stop = inventory.subscribe(() => {});
    await inventory.refresh();
    expect(inventory.snapshot().canvases).toEqual(
      sampleCanvases.map(({ layout, group, markerFile }) => ({
        objectId: markerFile.objectId,
        status: "ready",
        id: layout.id,
        layout,
        groupId: group.id,
        roomId: group.channelWireId,
      })),
    );
    stop();
    const files = data.state(views.files).value;
    for (const { layout, group, markerFile } of sampleCanvases) {
      expect(files).toContainEqual({ ...markerFile, path: marker(layout.id) });
      expect(data.state(views.canvas(layout.id, markerFile.objectId)).value).toEqual({
        status: "ready",
        layout,
      });
      expect(groups.value.find((entry) => entry.id === group.id)).toMatchObject(group);
      expect(data.state(views.chats).value?.find((entry) => entry.id === group.id)).toMatchObject(
        group,
      );
      expect(data.state(views.lanes(group.id)).value).toMatchObject({
        kind: "lanes",
        canPost: false,
        canSend: true,
      });
      expect(data.state(views.stream(group.id)).value).toMatchObject({
        kind: "stream",
        groupId: group.id,
      });
    }
  });
  it("opens one packing list from both canvases and reveals nothing for the missing reference", async () => {
    const [plans, weekend] = sampleCanvases;
    const shared = weekend!.layout.cards[0]!.reference;
    const absent = weekend!.layout.cards[1]!.reference;
    expect(plans!.layout.cards.some((c) => c.reference === shared)).toBe(true);
    const client = createSampleClient(sampleScope.origin, sampleCanvasOps);
    const { references: work } = await readWorkReferences(
      client,
      sampleScope.workspaceId,
      [shared, absent],
      new AbortController().signal,
      "canvas",
    );
    expect(Object.keys(work)).toEqual([shared, absent]);
    expect(work[shared]).toMatchObject({ kind: "file", path: LIVE_PAGE, objectId: OBJECT_ID });
    expect(work[absent]).toBeNull();
    const data = createSampleWorkspace(null);
    const { workspaceId, instance } = data;
    const push = vi.fn();
    for (const { layout } of sampleCanvases) {
      const source = canvasSources(
        { workspaceId, instance, cards: shownCards(layout) },
        {
          data,
          signIn: { client, isCurrent: () => true },
          push,
          changes: widgetChanges(data),
          android: false,
          closeLibrary: vi.fn(),
          loadBrowser: vi.fn(),
          browserFailure: vi.fn(),
          openFailed: vi.fn(),
          openList: vi.fn(),
          documentCollections: () => null,
          apps: null,
          collections: null,
        },
        () => {},
      );
      const stop = source.start();
      await source.refresh();
      for (const card of layout.cards) {
        if (card.reference === "room") continue;
        if (card.reference === "browser") {
          expect(source.source(card.id)).toMatchObject({
            kind: "browser",
            host: "en.wikipedia.org",
            desktop: false,
          });
          continue;
        }
        if (card.reference === absent) {
          expect(source.source(card.id)).toEqual({ kind: "unavailable" });
          await source.open(card.id);
          expect(source.source(card.id)).toEqual({ kind: "unavailable" });
          continue;
        }
        expect(source.source(card.id).kind).toBe("page");
        if (card.reference === shared) await source.open(card.id);
      }
      stop();
    }
    expect(push).toHaveBeenCalledTimes(2);
    for (const [route] of push.mock.calls) {
      expect(route).toEqual({
        pathname: "/page",
        params: {
          workspace: workspaceId,
          instance: String(instance),
          path: LIVE_PAGE,
          objectId: OBJECT_ID,
          t0: expect.stringMatching(/^\d+$/),
        },
      });
    }
    expect(data.state(views.page(LIVE_PAGE)).value).toMatchObject({
      kind: "page",
      objectId: OBJECT_ID,
    });
  });
});
