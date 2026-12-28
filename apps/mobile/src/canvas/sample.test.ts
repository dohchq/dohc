import { describe, expect, it } from "vitest";
import { createSampleWorkspace, sampleScope } from "../conversation/sample";
import { LIVE_PAGE, OBJECT_ID } from "../pages/sample";
import { fileWriteOperations } from "../server/fileWrites";
import { additions, changes, place, placedAll, shifted } from "./arrangement";
import { createSampleClient } from "../server/sample";
import { views } from "../server/workspaceData";
import { canvasCreation } from "./connected/create";
import { connectedCanvases, shownCards } from "./connected/model";
import { sampleCanvases } from "./sample";

describe("sample canvas launch", () => {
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
});
