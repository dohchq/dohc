import { afterEach, expect, it, vi } from "vitest";
import { addSample, cameraAt, flick, glide, settle, type PanSample } from "./cameraMotion";
import { world, zoomAt } from "./stageGeometry";

vi.mock("../reducedMotion", async (original) => ({
  ...(await original<typeof import("../reducedMotion")>()),
  prefersReducedMotion: () => reduced,
}));
let reduced = false;
afterEach(() => {
  reduced = false;
});

const from = { x: 80, y: -60, zoom: 0.5 };

it("glides along the app's settle curve and ends exactly on the goal", () => {
  expect(settle(0)).toBe(0);
  expect(settle(1)).toBe(1);
  // cubic-bezier(0.2, 0.8, 0.3, 1) has covered most of the way by half time.
  expect(settle(0.5)).toBeCloseTo(0.93, 2);
  const to = { x: 300, y: 40, zoom: 1.7 };
  const course = glide(from, to)!;
  expect(course.duration).toBe(160);
  expect(cameraAt(course, 0)).toEqual(from);
  expect(cameraAt(course, 160)).toBe(to);
  expect(glide(from, { ...from })).toBeNull();
});

it("keeps the point being zoomed at still for the whole glide", () => {
  const pivot = { x: 410, y: 230 };
  const course = glide(from, zoomAt(from, pivot, 3))!;
  const held = world(from, pivot);
  for (const elapsed of [10, 40, 90, 150]) {
    const point = world(cameraAt(course, elapsed), pivot);
    expect(point.x).toBeCloseTo(held.x, 6);
    expect(point.y).toBeCloseTo(held.y, 6);
  }
});

const pan = (speed: number, count = 6, gap = 10): PanSample[] =>
  Array.from({ length: count }, (_, i) => ({ x: i * gap * speed, y: 0, at: 1000 + i * gap }));

it("coasts on from the release speed, slowing all the way to a stop", () => {
  const course = flick(from, pan(1), 1055)!;
  const x = (elapsed: number) => cameraAt(course, elapsed).x;
  expect(x(0)).toBe(from.x);
  // It leaves at the speed the pointer had: 1 px/ms.
  expect(x(1) - x(0)).toBeCloseTo(1, 1);
  const frames = Array.from({ length: 60 }, (_, i) => x((i + 1) * 16) - x(i * 16));
  for (let i = 1; i < frames.length; i++) expect(frames[i]!).toBeLessThan(frames[i - 1]!);
  const { duration, to } = course;
  expect(x(duration)).toBe(to.x);
  expect(x(duration) - x(duration - 16)).toBeLessThan(0.5);
  expect(to).toMatchObject({ y: from.y, zoom: from.zoom });
});

it("caps the speed without bending the direction", () => {
  const samples = pan(40).map((s) => ({ ...s, y: s.x / 2 }));
  const to = flick(from, samples, 1050)!.to;
  expect(Math.hypot(to.x - from.x, to.y - from.y)).toBeLessThan(4 * 260);
  expect((to.y - from.y) / (to.x - from.x)).toBeCloseTo(0.5);
});

it("needs two samples over real time, and no pause before release", () => {
  expect(flick(from, [], 1000)).toBeNull();
  expect(flick(from, pan(1, 1), 1001)).toBeNull();
  expect(flick(from, pan(1, 5, 0), 1000)).toBeNull();
  expect(flick(from, pan(1), 1050 + 51)).toBeNull();
  expect(flick(from, pan(0.05), 1050)).toBeNull();
});

it("reads the release speed from the last moments of a long pan", () => {
  const samples: PanSample[] = [];
  for (const sample of pan(3, 40)) addSample(samples, sample);
  const { x, at } = samples.at(-1)!;
  // The hand slows right down, then lets go.
  for (let i = 1; i <= 10; i++) addSample(samples, { x: x + i, y: 0, at: at + i * 10 });
  expect(samples.length).toBeLessThanOrEqual(9);
  expect(flick(from, samples, at + 100)).toBeNull();
});

it("still flicks when a slow computer sees a move only every 60 ms", () => {
  const samples: PanSample[] = [];
  for (const sample of pan(1, 6, 60)) addSample(samples, sample);
  expect(flick(from, samples, samples.at(-1)!.at + 45)).not.toBeNull();
});

it("does neither when less motion is asked for", () => {
  reduced = true;
  expect(glide(from, { ...from, x: 500 })).toBeNull();
  expect(flick(from, pan(1), 1055)).toBeNull();
});
