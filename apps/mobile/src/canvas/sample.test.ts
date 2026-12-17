import { marker } from "@dohc/workspace-contracts/canvas";
import { describe, expect, it, vi } from "vitest";
import { createSampleWorkspace, sampleChatOps, sampleScope } from "../conversation/sample";
import { LIVE_PAGE, OBJECT_ID } from "../pages/sample";
import { createSampleClient } from "../server/sample";
import { views } from "../server/workspaceData";
import { readChats, readWorkReferences } from "../server/workspaceReads";
import { connectedCanvases, shownCards } from "./connected/model";
import { canvasSources } from "./sources/sources";
import { sampleCanvases, sampleCanvasOps } from "./sample";

describe("sample canvas launch", () => {
  it("opens separate chat-only Rooms through the same Group identities as the server", async () => {
    const data = createSampleWorkspace(null);
    const server = createSampleClient(sampleScope.origin, sampleChatOps(null));
    const groups = await readChats(server, data.workspaceId, new AbortController().signal);
    const inventory = connectedCanvases(data, { isCurrent: () => true });
    const stop = inventory.subscribe(() => {});
    await inventory.refresh();
    expect(inventory.snapshot().canvases).toEqual(
      sampleCanvases.map(({ layout, group }) => ({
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
    const work = await readWorkReferences(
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
          android: false,
          closeLibrary: vi.fn(),
          loadBrowser: vi.fn(),
          browserFailure: vi.fn(),
          confirmFilters: async () => false,
          apps: null,
          lists: false,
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
        },
      });
    }
    expect(data.state(views.page(LIVE_PAGE)).value).toMatchObject({
      kind: "page",
      objectId: OBJECT_ID,
    });
  });
});
