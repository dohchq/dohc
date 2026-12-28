import { viewport } from "../stageGeometry";
import type { Bounds, Camera } from "../types";
import type { WaitingQuestion } from "./needsYouStack";

export function nextQuestion(questions: readonly WaitingQuestion[], last?: string) {
  const index = questions.findIndex((q) => q.id === last);
  return questions[index + 1] ?? questions[0];
}

export const sides = ["left", "right", "above", "below"] as const;
export type Side = (typeof sides)[number];

// Aim at the same spot as the dot in the widget's title bar. A sliver of the
// body at the edge doesn't help someone find a question above the screen.
export function direction(bounds: Bounds, camera: Camera, area: ReturnType<typeof viewport>) {
  const { center, width, height } = area;
  if (width <= 0 || height <= 0) return null;
  const dx = camera.x + (bounds.x + 22) * camera.zoom - center.x;
  const dy = camera.y + (bounds.y + 18) * camera.zoom - center.y;
  const w = Math.max(1, width / 2 - 4);
  const h = Math.max(1, height / 2 - 4);
  if (Math.abs(dx) <= w && Math.abs(dy) <= h) return null;
  const horizontal = Math.abs(dx) * h > Math.abs(dy) * w;
  const side: Side = horizontal ? (dx < 0 ? "left" : "right") : dy < 0 ? "above" : "below";
  const scale = Math.min(w / Math.abs(dx), h / Math.abs(dy));
  // Adjacent sides leave each other room for a full hit target in the corners.
  const inset = (v: number, limit: number) =>
    Math.sign(v) * Math.min(Math.abs(v), Math.max(0, limit - 48));
  return {
    side,
    x: center.x + (horizontal ? dx * scale : inset(dx * scale, w)),
    y: center.y + (horizontal ? inset(dy * scale, h) : dy * scale),
    angle: Math.atan2(dy, dx),
  };
}
