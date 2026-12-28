import { expect, it } from "vitest";
import { viewport } from "../stageGeometry";
import { direction, nextQuestion } from "./questionDirections";

const camera = { x: 0, y: 0, zoom: 1 };
const bounds = { x: 100, y: 100, width: 420, height: 400 };
const area = viewport({ width: 1100, height: 720 });

it("follows a waiting title even when most of its widget is still on screen", () => {
  expect(direction(bounds, camera, area)).toBeNull();
  expect(direction(bounds, camera, viewport({ width: 0, height: 0 }))).toBeNull();
  expect(direction(bounds, { ...camera, y: -150 }, area)?.side).toBe("above");
  expect(direction(bounds, { ...camera, x: 2000 }, area)?.side).toBe("right");
  expect(direction(bounds, { ...camera, x: -2000 }, area)?.side).toBe("left");
  expect(direction(bounds, { ...camera, x: -350, y: 1000, zoom: 0.2 }, area)?.side).toBe("below");
});
it("keeps corner arrows apart and clear of both footer rows", () => {
  const narrow = viewport({ width: 600, height: 800 });
  const below = direction(bounds, { ...camera, x: 600, y: 730 }, narrow)!;
  const right = direction(bounds, { ...camera, x: 830, y: 600 }, narrow)!;
  expect(below.side).toBe("below");
  expect(right.side).toBe("right");
  expect(below.y + 20).toBeLessThanOrEqual(800 - 134);
  expect(right.x - below.x).toBeGreaterThanOrEqual(47);
  expect(below.y - right.y).toBeGreaterThanOrEqual(47);
});
it("cycles without skipping the next question when the previous one was answered", () => {
  const items = ["first", "second"].map((id) => ({
    kind: "chat" as const,
    id,
    threadId: "t",
    messageId: id,
    channelId: "room",
    post: false,
    askedAtMs: 1,
  }));
  expect(nextQuestion(items)?.id).toBe("first");
  expect(nextQuestion(items, "first")?.id).toBe("second");
  expect(nextQuestion(items, "second")?.id).toBe("first");
  expect(nextQuestion(items.slice(1), "first")?.id).toBe("second");
});
