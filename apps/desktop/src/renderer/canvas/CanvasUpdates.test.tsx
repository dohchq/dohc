// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ACK_MS } from "../reducedMotion";
import { CanvasUpdates } from "./CanvasUpdates";
import { SeenCanvas } from "./seen";
import type { CanvasStageHandle } from "./CanvasStage";
import type { Placement } from "./types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

const widget = (id: string, x: number, reference = id) => ({
  id,
  reference,
  seenAs: id + "@version",
  source: { kind: "file" as const, path: id },
  z: 1,
  bounds: { x, y: 0, width: 200, height: 300 },
});

function canvas() {
  vi.useFakeTimers();
  const seen = new SeenCanvas("mine", "trip");
  const stage = { focusStage: vi.fn(), reveal: vi.fn(), restore: vi.fn(), moving: () => false };
  const focus = vi.fn();
  const position = { current: { center: { x: 100, y: -75 }, zoom: 1.25 } };
  const view = (placements: Placement[]) => (
    <CanvasUpdates
      slot={document.body}
      hidden={false}
      seen={seen}
      placements={placements}
      stage={{ current: stage as unknown as CanvasStageHandle }}
      position={position}
      active="here"
      focus={focus}
      title={(p) => p.id}
    />
  );
  return { seen, stage, focus, position, view };
}

it("keeps one wake-up for a burst of changes, including repeats and acknowledgements", () => {
  const { seen, view } = canvas();
  const placements = Array.from({ length: 200 }, (_, i) => widget(String(i), i * 300));
  render(view(placements));
  const schedule = vi.spyOn(globalThis, "setTimeout");
  act(() => {
    for (const p of placements) seen.markUnseen(p.seenAs);
    vi.advanceTimersByTime(ACK_MS);
    for (const p of placements) seen.markUnseen(p.seenAs);
    for (const p of placements.slice(100)) seen.seen(p.seenAs);
    vi.advanceTimersByTime(99);
  });
  expect(screen.queryByRole("group", { name: "Canvas changes" })).toBeNull();
  // jsdom also posts storage events with a zero delay.
  expect(schedule.mock.calls.filter(([, delay]) => delay)).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByRole("button", { name: "Show 100 changed widgets" })).toBeTruthy();
  const beat = vi.spyOn(seen, "beat");
  act(() => {
    for (const p of placements.slice(0, 100)) seen.markUnseen(p.seenAs);
  });
  expect(beat).toHaveBeenCalledTimes(100);
});

it("only looks up changed widgets and keeps placement order when they overlap", () => {
  const { seen, view, focus } = canvas();
  const quiet = widget("quiet", 100);
  const first = widget("first", 200);
  const second = widget("second", 200);
  const read = vi.fn(() => quiet.seenAs);
  render(
    view([
      {
        ...quiet,
        get seenAs() {
          return read();
        },
      },
      first,
      second,
    ]),
  );
  read.mockClear();
  act(() => {
    seen.markUnseen(second.seenAs);
    seen.markUnseen(first.seenAs);
    vi.advanceTimersByTime(ACK_MS + 100);
  });
  fireEvent.click(screen.getByRole("button", { name: "Show 2 changed widgets" }));
  expect(focus).toHaveBeenCalledWith("first");
  expect(read).not.toHaveBeenCalled();
});

it("keeps later deadlines when the first mark clears and starts a fresh wait for its next change", () => {
  const { seen, view } = canvas();
  const first = widget("first", 200);
  const second = widget("second", 300);
  seen.markUnseen(first.seenAs);
  const { rerender, unmount } = render(view([first, second]));
  act(() => {
    vi.advanceTimersByTime(200);
    seen.markUnseen(second.seenAs);
    vi.advanceTimersByTime(100);
    seen.seen(first.seenAs);
    seen.markUnseen(first.seenAs);
    vi.advanceTimersByTime(ACK_MS - 1);
  });
  expect(screen.queryByRole("group", { name: "Canvas changes" })).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByRole("button", { name: "Show 1 changed widget" }).title).toContain("second");
  rerender(view([first]));
  expect(screen.queryByRole("group", { name: "Canvas changes" })).toBeNull();
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(screen.getByRole("button", { name: "Show 1 changed widget" }).title).toContain("first");
  const beat = vi.spyOn(seen, "beat");
  seen.markUnseen(second.seenAs);
  unmount();
  seen.markUnseen(first.seenAs);
  expect(beat).not.toHaveBeenCalled();
});

it("lets me visit off-screen changes and get back even after the glows clear", () => {
  const { seen, stage, focus, position, view } = canvas();
  const origin = position.current;
  const here = widget("here", 0);
  const { rerender } = render(
    view([here, widget("last", 4000), widget("second", 3000), widget("first", 2000)]),
  );
  act(() => {
    seen.markUnseen("first@version");
    vi.advanceTimersByTime(1300);
  });
  rerender(view([here, widget("last", 4000), widget("second", 3000), widget("first", 2000)]));
  act(() => {
    seen.markUnseen("here@version");
    vi.advanceTimersByTime(400);
  });
  expect(screen.getByRole("button", { name: "Show 1 changed widget" })).toBeTruthy();
  act(() => {
    for (const id of ["here", "first", "second", "last"]) seen.markUnseen(id + "@version");
    seen.seen("here@version");
    vi.advanceTimersByTime(2_000);
  });
  expect(stage.reveal).not.toHaveBeenCalled();
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  press("Show 3 changed widgets");
  expect(focus).toHaveBeenCalledWith("first");
  expect(seen.beat("first@version")).toBeGreaterThan(0);
  position.current = { center: { x: 2000, y: 0 }, zoom: 1 };
  act(() => {
    for (const id of ["first", "second", "last"]) seen.seen(id + "@version");
  });
  const moved = widget("last", 8200);
  rerender(view([here, widget("second", 3000, "different"), moved]));
  press("Next change");
  expect(stage.reveal).toHaveBeenLastCalledWith(moved.bounds, "read");
  press("Back to previous view");
  expect(stage.focusStage).toHaveBeenCalledOnce();
  expect(stage.restore).toHaveBeenCalledWith(origin, "glide");
  expect(focus).toHaveBeenLastCalledWith("here");
  expect(screen.queryByRole("group", { name: "Canvas changes" })).toBeNull();
});
