import { describe, expect, it } from "vitest";
import { canvasRows, roomBinding, selectedCanvas } from "./overview";

const card = (id: string, x: number, y: number, z = 0) => ({
  id,
  reference: "one-source",
  z,
  bounds: { x, y, width: 300, height: 200 },
});
const cards = [card("right", 230, 60), card("left", -90, 0), card("low", 200, 1000000)];
const ready = {
  status: "ready",
  id: "plan",
  roomId: "room",
  groupId: "planning",
  layout: {
    id: "plan",
    title: "Plan",
    roomId: "room",
    channelName: "Plan",
    version: 1 as const,
    cards,
  },
} as const;
const pin = {
  workspaceId: "home",
  instance: 1,
  canvasId: "plan",
  channelName: "Plan",
  roomId: "room",
  groupId: "planning",
};

describe("phone canvas overview", () => {
  it("keeps neighbors side by side, compresses remote gaps and preserves every placement", () => {
    const rows = canvasRows(cards, 360, 1);
    expect(rows.map((row) => row.map(({ id }) => id))).toEqual([["left", "right"], ["low"]]);
    expect(cards[0]?.id).toBe("right");
    for (const [width, scale] of [
      [280, 1],
      [360, 2],
    ] as const) {
      expect(canvasRows(cards, width, scale).map((row) => row.length)).toEqual([1, 1, 1]);
    }
  });
  it("leaves a separate target for exact overlaps and breaks ties consistently", () => {
    const stack = [
      card("b", -1000000, -1000000),
      card("a", -1000000, -1000000),
      card("c", -1000000, -1000000, 2),
    ];
    const rows = canvasRows(stack, 390, 1);
    expect(rows.map((row) => row.map(({ id }) => id))).toEqual([["c"], ["a"], ["b"]]);
    expect(canvasRows(stack.reverse(), 390, 1)).toEqual(rows);
  });
  it("starts on open work, respects a selected failure and never silently switches an open Room", () => {
    const locked = { id: "other", status: "locked" } as const;
    expect(selectedCanvas([locked, ready], null)).toBe(ready);
    expect(selectedCanvas([locked, ready], "other")).toBe(locked);
    expect(selectedCanvas([], null)).toBeUndefined();
    const home = { status: "ready" as const, workspaceId: "home", instance: 1, canvases: [ready] };
    expect(roomBinding(pin, home)).toEqual(pin);
    const loading = { ...home, canvases: [{ id: "plan", status: "loading" as const }] };
    expect(roomBinding(pin, loading)).toBeNull();
    for (const mismatch of [
      { ...home, workspaceId: "other" },
      { ...home, instance: 2 },
      { ...home, canvases: [] },
      { ...home, canvases: [{ ...locked, id: "plan" }] },
      { ...home, canvases: [{ ...ready, roomId: "other" }] },
      { ...home, canvases: [{ ...ready, groupId: "other" }] },
      { ...home, canvases: [{ ...ready, id: "other" }] },
    ])
      expect(roomBinding(pin, mismatch)).toBeNull();
  });
});
