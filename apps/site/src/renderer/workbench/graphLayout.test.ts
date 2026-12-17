import { describe, expect, it } from "vitest";
import {
  ALPHA_MIN,
  createLayout,
  createLayoutEngine,
  DEFAULT_FORCES,
  placeNodes,
  settled,
  tick,
  type LayoutFrame,
} from "./graphLayout";

function ring(count: number): [number, number][] {
  return Array.from({ length: count }, (_, i) => [i, (i + 1) % count] as [number, number]);
}

function layoutOf(
  count: number,
  links: readonly (readonly [number, number])[],
  seed: (index: number) => { x: number; y: number } | undefined = () => undefined,
) {
  const placed = placeNodes(count, seed);
  return createLayout(
    placed.x,
    placed.y,
    Uint32Array.from(links, ([s]) => s),
    Uint32Array.from(links, ([, t]) => t),
    placed.alpha,
  );
}

describe("graphLayout", () => {
  it("settles to finite, separated positions", () => {
    const layout = layoutOf(40, ring(40));
    let ticks = 0;
    while (!settled(layout) && ticks < 1000) {
      tick(layout, DEFAULT_FORCES);
      ticks++;
    }
    expect(settled(layout)).toBe(true);
    expect(layout.alpha).toBeLessThan(ALPHA_MIN);
    let closest = Infinity;
    for (let i = 0; i < 40; i++) {
      expect(Number.isFinite(layout.x[i])).toBe(true);
      for (let j = i + 1; j < 40; j++) {
        closest = Math.min(
          closest,
          Math.hypot(layout.x[i]! - layout.x[j]!, layout.y[i]! - layout.y[j]!),
        );
      }
    }
    expect(closest).toBeGreaterThan(5);
  });

  it("keeps a pinned node where it was put", () => {
    const layout = layoutOf(10, ring(10));
    layout.pinned[3] = 1;
    layout.x[3] = 500;
    layout.y[3] = -200;
    for (let i = 0; i < 30; i++) tick(layout, DEFAULT_FORCES);
    expect(layout.x[3]).toBe(500);
    expect(layout.y[3]).toBe(-200);
  });
});

describe("layout engine", () => {
  function engine() {
    const frames: LayoutFrame[] = [];
    const queue: (() => void)[] = [];
    const layout = createLayoutEngine(
      (frame) => frames.push(frame),
      (run) => queue.push(run),
    );
    const flush = () => {
      while (queue.length) queue.shift()!();
    };
    const model = (generation: number, count: number) => {
      const placed = placeNodes(count, () => undefined);
      layout.receive({
        type: "model",
        generation,
        x: placed.x,
        y: placed.y,
        source: Uint32Array.from(ring(count), ([s]) => s),
        target: Uint32Array.from(ring(count), ([, t]) => t),
        alpha: placed.alpha,
      });
    };
    return { layout, frames, queue, flush, model };
  }

  it("posts one frame per buffer the renderer hands back", () => {
    const { layout, frames, flush, model } = engine();
    model(1, 6);
    flush();
    flush();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.positions).toHaveLength(12);
    layout.receive({ type: "frame", generation: 1, positions: new Float32Array(12) });
    flush();
    expect(frames).toHaveLength(2);
    expect(frames[1]!.generation).toBe(1);
  });

  it("drops a buffer from an older model", () => {
    const { layout, frames, flush, model } = engine();
    model(1, 6);
    flush();
    model(2, 4);
    flush();
    layout.receive({ type: "frame", generation: 1, positions: new Float32Array(12) });
    flush();
    expect(frames.map((frame) => frame.generation)).toEqual([1, 2]);
  });

  it("stops while hidden and resumes when shown", () => {
    const { layout, frames, flush, model } = engine();
    layout.receive({ type: "visible", visible: false });
    model(1, 6);
    flush();
    expect(frames).toHaveLength(0);
    layout.receive({ type: "visible", visible: true });
    flush();
    expect(frames).toHaveLength(1);
  });

  it("stops once settled", () => {
    const { layout, frames, flush, model } = engine();
    model(1, 6);
    for (let i = 0; i < 2000 && !frames.at(-1)?.settled; i++) {
      flush();
      const last = frames.at(-1)!;
      layout.receive({ type: "frame", generation: 1, positions: last.positions });
    }
    expect(frames.at(-1)!.settled).toBe(true);
    const count = frames.length;
    flush();
    expect(frames).toHaveLength(count);
  });
});
