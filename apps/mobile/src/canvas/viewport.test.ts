import { expect, it } from "vitest";
import { onScreen, roomJump } from "./viewport";

it("counts a row as looked at once half of it, or half the screen, shows", () => {
  const screen = { y: 100, height: 600 };
  expect(onScreen({ y: 650, height: 100 }, screen)).toBe(true);
  expect(onScreen({ y: 660, height: 100 }, screen)).toBe(false);
  expect(onScreen({ y: 40, height: 100 }, screen)).toBe(false);
  expect(onScreen({ y: -500, height: 2000 }, screen)).toBe(true);
  expect(onScreen({ y: 0, height: 100 }, { y: 0, height: 0 })).toBe(false);
});

it("points to a waiting Room until its heading comes into view, in either direction", () => {
  const room = { row: "left", inset: 32 };
  const rows = new Map([["left", { y: 900, height: 1200 }]]);
  const screen = { rows, y: 100, height: 600 };
  const jump = roomJump(room, screen);
  expect(jump).toEqual({ edge: "down", y: 908 });
  expect(roomJump(room, { ...screen, y: jump!.y })).toBeNull();
  // The heading is gone even while the bottom half of a normal-sized Room still shows.
  expect(roomJump(room, { ...screen, y: 980 })?.edge).toBe("up");
  // The other card in this row is tall. Its bottom can still show long after the question left.
  expect(roomJump(room, { ...screen, y: 1100 })).toEqual({ edge: "up", y: 908 });
  expect(roomJump(null, screen)).toBeNull();
  expect(roomJump(room, { ...screen, height: 0 })).toBeNull();
  expect(roomJump(room, { ...screen, rows: new Map() })).toBeNull();
});

it("uses the Room's current position after a reflow and never jumps before the start", () => {
  const room = { row: "room", inset: 0 };
  const rows = new Map([["room", { y: 0, height: 112 }]]);
  const screen = { rows, y: 400, height: 600 };
  expect(roomJump(room, screen)).toEqual({ edge: "up", y: 0 });
  rows.set("room", { y: 500, height: 112 });
  expect(roomJump(room, screen)).toBeNull();
});
