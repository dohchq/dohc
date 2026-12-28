// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasUpdates } from "./CanvasUpdates";
import { SeenCanvas } from "./seen";
import type { CanvasStageHandle } from "./CanvasStage";
import type { Placement } from "./types";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it("lets me visit off-screen changes and get back even after the glows clear", () => {
  vi.useFakeTimers();
  const seen = new SeenCanvas("mine", "trip");
  const stage = { focusWidget: vi.fn(), reveal: vi.fn(), restore: vi.fn(), moving: () => false };
  const focus = vi.fn();
  const position = { current: { center: { x: 100, y: -75 }, zoom: 1.25 } };
  const origin = position.current;
  const widget = (id: string, x: number, reference = id) => ({
    id,
    reference,
    seenAs: id + "@version",
    source: { kind: "file" as const, path: id },
    z: 1,
    bounds: { x, y: 0, width: 200, height: 300 },
  });
  const here = widget("here", 0);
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
  expect(stage.focusWidget).toHaveBeenCalledWith("here");
  expect(stage.restore).toHaveBeenCalledWith(origin, "glide");
  expect(focus).toHaveBeenLastCalledWith("here");
  expect(screen.queryByRole("group", { name: "Canvas changes" })).toBeNull();
});
