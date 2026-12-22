import { expect, it } from "vitest";
import { tapStep } from "./useConfirmedTaps";

const now = { visible: true, canvasId: "a", ready: false, checking: true, failed: false };
const room = { control: "room", canvasId: "a" } as const;

it("holds a tap until its own canvas is confirmed, then acts or says it could not", () => {
  expect(tapStep(room, now)).toBe("wait");
  expect(tapStep(room, { ...now, ready: true, checking: false })).toBe("run");
  expect(tapStep(room, { ...now, checking: false, failed: true })).toBe("fail");
  // The server answered that it is locked or gone, which the screen says itself.
  expect(tapStep(room, { ...now, checking: false })).toBe("drop");
});

it("never acts on a canvas shown in its place, or after the person leaves", () => {
  expect(tapStep(room, { ...now, canvasId: "b", ready: true })).toBe("drop");
  expect(tapStep(room, { ...now, visible: false, ready: true })).toBe("drop");
  expect(tapStep({ control: "create", canvasId: null }, { ...now, canvasId: "b" })).toBe("wait");
});
