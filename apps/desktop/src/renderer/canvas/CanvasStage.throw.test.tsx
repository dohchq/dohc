// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasStage } from "./CanvasStage";
import type { Move, Placement } from "./types";
import { playSound } from "../sound";

vi.mock("../sound", () => ({ playSound: vi.fn() }));

type Props = ComponentProps<typeof CanvasStage>;
const card = (id: string, x: number, y: number, width = 200, height = 100): Placement => ({
  id,
  source: { kind: "app", path: id },
  z: 1,
  bounds: { x, y, width, height },
});
let now = 0;

beforeEach(() => {
  vi.useFakeTimers();
  now = 1000;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1000, 800),
  );
  vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => now);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.systemReducedMotion;
});

function setup(first = [card("a", 100, 100)], more: Partial<Props> = {}) {
  let placements = first;
  const element = () => (
    <CanvasStage
      placements={placements}
      camera={{ x: 0, y: 0, zoom: 1 }}
      activeId={null}
      expandedId={null}
      onCamera={vi.fn()}
      onFocus={vi.fn()}
      onExpand={vi.fn()}
      renderTitle={(p) => p.id}
      renderBody={() => null}
      onMove={onMove}
      {...more}
    />
  );
  const onMove = vi.fn((moves: readonly Move[], _input: string) => {
    placements = placements.map((p) => ({
      ...p,
      bounds: moves.find((m) => m.id === p.id)?.to ?? p.bounds,
    }));
    rerender(element());
  });
  const { rerender } = render(element());
  const stage = screen.getByRole("region", { name: "Canvas" });
  const press = { pointerId: 3, button: 0 };
  // Moves by `step` every 10 ms, then lets go after `pause`.
  const toss = (step: [number, number], { pause = 5, on = "a", ...keys } = {} as Toss) => {
    let x = 150;
    let y = 110;
    const target =
      on === "a"
        ? screen.getByRole("group", { name: "a" })
        : stage.querySelector(`[data-cv-edge="${on}"]`)!;
    fireEvent.pointerDown(target, { ...press, ...keys, clientX: x, clientY: y });
    for (let i = 0; i < 6; i++) {
      now += 10;
      x += step[0];
      y += step[1];
      fireEvent.pointerMove(stage, { ...press, ...keys, clientX: x, clientY: y });
    }
    now += pause;
    fireEvent.pointerUp(stage, { ...press, ...keys, clientX: x, clientY: y });
  };
  return {
    stage,
    toss,
    onMove,
    to: () => onMove.mock.lastCall?.[0][0]!.to,
    x: () =>
      Number(
        /translate\((-?[\d.]+)px/.exec(
          screen.getByRole("article", { name: "a", hidden: true }).style.transform,
        )![1],
      ),
    frame: (n = 1) =>
      act(() => {
        for (let i = 0; i < n; i++) vi.advanceTimersToNextFrame();
      }),
  };
}
type Toss = { pause?: number; on?: string; ctrlKey?: boolean };

it("slides a widget on from where a fast release let it go, as one saved move", () => {
  const { toss, onMove, to, x, frame } = setup();
  toss([20, 0]);
  expect(onMove).toHaveBeenCalledExactlyOnceWith(
    [{ id: "a", from: card("a", 100, 100).bounds, to: to() }],
    "drag",
  );
  // Let go at 220, going 2 pixels a millisecond.
  expect(to()).toMatchObject({ x: 300, y: 100 });
  frame();
  expect(x()).toBeGreaterThan(220);
  expect(x()).toBeLessThan(300);
  frame(12);
  expect(x()).toBe(300);
});

it("leaves a widget where it is let go slowly, after a pause, with the snap-off key or with reduced motion", () => {
  const { toss, to } = setup();
  toss([10, 0]);
  expect(to()!.x).toBe(160);
  toss([20, 0], { pause: 60 });
  expect(to()!.x).toBe(280);
  toss([-20, 0], { ctrlKey: true });
  expect(to()!.x).toBe(160);
  document.documentElement.dataset.systemReducedMotion = "true";
  toss([20, 0]);
  expect(to()!.x).toBe(280);
});

it("never throws a resize", () => {
  const { toss, to } = setup([card("a", 100, 100, 300, 200)]);
  toss([20, 0], { on: "e" });
  expect(to()).toEqual({ x: 100, y: 100, width: 420, height: 200 });
});

it("never throws a selection", () => {
  const { stage, toss, onMove } = setup([card("a", 100, 100), card("b", 100, 400)]);
  fireEvent.keyDown(stage, { key: "a", ctrlKey: true });
  toss([20, 0]);
  expect(onMove.mock.lastCall![0].map(({ to }) => to.x)).toEqual([220, 220]);
});

it("lands in view, and leaves a widget larger than the view where it is let go", () => {
  const { toss, to } = setup([card("a", 600, 100)]);
  toss([25, 0]);
  // 24 pixels from the right edge.
  expect(to()!.x).toBe(776);
  cleanup();
  const large = setup([card("a", 0, 100, 990, 100)]);
  large.toss([20, 0]);
  expect(large.to()!.x).toBe(120);
});

it("slides back when it is thrown to where it started, and saves nothing", () => {
  const { toss, onMove, to, x, frame } = setup([card("a", 600, 100)]);
  toss([25, 0]);
  frame(12);
  expect(to()!.x).toBe(776);
  onMove.mockClear();
  // Out by 100 pixels, then back by 50 and let go.
  const stage = screen.getByRole("region", { name: "Canvas" });
  const press = { pointerId: 3, button: 0, clientY: 110 };
  fireEvent.pointerDown(screen.getByRole("group", { name: "a" }), { ...press, clientX: 800 });
  for (const clientX of [750, 700]) {
    now += 200;
    fireEvent.pointerMove(stage, { ...press, clientX });
  }
  for (const clientX of [725, 750]) {
    now += 10;
    fireEvent.pointerMove(stage, { ...press, clientX });
  }
  fireEvent.pointerUp(stage, { ...press, clientX: 750 });
  expect(onMove).not.toHaveBeenCalled();
  frame();
  expect(x()).toBeGreaterThan(726);
  expect(x()).toBeLessThan(776);
  frame(12);
  expect(x()).toBe(776);
});

it("stays where it is let go when it would land on another widget", () => {
  const { toss, to } = setup([card("a", 100, 100), card("b", 450, 150)]);
  toss([20, 0]);
  expect(to()!.x).toBe(220);
  cleanup();
  // Even when they already touch as it is let go.
  const touching = setup([card("a", 100, 100), card("b", 300, 100)]);
  touching.toss([20, 0]);
  expect(touching.to()!.x).toBe(220);
});

it("lets a press catch a thrown widget midway", () => {
  const { stage, toss, to, x, frame } = setup();
  toss([20, 0]);
  frame(3);
  const caught = x();
  expect(caught).toBeLessThan(300);
  const press = { pointerId: 4, button: 0, clientX: 400, clientY: 110 };
  fireEvent.pointerDown(screen.getByRole("group", { name: "a" }), press);
  frame(12);
  expect(x()).toBe(caught);
  now += 500;
  fireEvent.pointerMove(stage, { ...press, clientY: 150 });
  now += 500;
  fireEvent.pointerUp(stage, { ...press, clientY: 150 });
  expect(to()).toMatchObject({ x: caught, y: 140 });
});

it("drops a widget on a canvas tab however fast it arrives", () => {
  const onReuse = vi.fn(async () => undefined);
  const { toss, onMove } = setup(undefined, { onReuse });
  const tab = document.body.appendChild(document.createElement("button"));
  tab.dataset.cvTab = "other";
  document.elementFromPoint = () => tab;
  toss([20, 0]);
  expect(onReuse).toHaveBeenCalledExactlyOnceWith("a", "other");
  expect(onMove).not.toHaveBeenCalled();
  tab.remove();
  delete (document as Partial<Document>).elementFromPoint;
});

it("sounds a throw as it is let go, like any drop, and not again where it lands", () => {
  const { toss, to, x, frame } = setup();
  const played = vi.mocked(playSound);
  played.mockClear();
  toss([20, 0]);
  expect(played.mock.calls).toEqual([["drop"]]);
  frame(40);
  expect(x()).toBe(to()!.x);
  expect(played.mock.calls).toEqual([["drop"]]);
});
