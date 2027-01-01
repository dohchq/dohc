// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasPlay } from "./CanvasPlay";
import type { CanvasPosition, CanvasStageHandle } from "./CanvasStage";
import type { PlayEdge } from "./canvasPlayModel";
import type { Placement } from "./types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function widget(id: string, x: number): Placement {
  return {
    id,
    reference: id,
    bounds: { x, y: 0, width: 400, height: 320 },
    source: { kind: "file", path: id + ".md" },
    z: 1,
  };
}

const ferry = widget("Ferry", 0);
const bridge = widget("Bridge", 600);
const gate = widget("Gate", 1200);
const cards = [gate, bridge, ferry];
const button = (name: string) => screen.getByRole("button", { name });
const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

function play(edges: PlayEdge[], received = false) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("cv-play-window")
      ? new DOMRect(20, 60, 800, 400)
      : new DOMRect(0, 0, 840, 540);
  });
  const origin = { center: { x: -20, y: 500 }, zoom: 0.52 };
  const position = { current: origin as CanvasPosition | null };
  const restore = vi.fn((view: CanvasPosition | null) => (position.current = view));
  const stage = { current: { restore, moving: () => false } as unknown as CanvasStageHandle };
  const focus = vi.fn();
  function Canvas({ placements }: { placements: Placement[] }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Play canvas
        </button>
        {open && (
          <CanvasPlay
            received={received}
            ctx={{ title: "Crossing" }}
            placements={placements}
            title={(p) => p.id}
            active="Bridge"
            stage={stage}
            position={position}
            focus={focus}
            edges={edges}
            close={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  const { rerender } = render(<Canvas placements={cards} />);
  const entry = button("Play canvas");
  entry.focus();
  fireEvent.click(entry);
  return {
    focus,
    origin,
    position,
    entry,
    change: (placements: Placement[]) => rerender(<Canvas placements={placements} />),
  };
}

it("waits at forks, treats a loop as a return and restores camera and both kinds of focus", async () => {
  const { focus, position, origin, entry } = play([
    { from: "Gate", to: "Bridge" },
    { from: "Gate", to: "Ferry", label: "By sea" },
    { from: "Ferry", to: "Gate" },
  ]);
  expect(focus).toHaveBeenLastCalledWith("Gate");
  expect(position.current?.center.x).toBe(1400);
  expect(position.current?.zoom).toBe(1.25);
  key("ArrowRight");
  expect(document.activeElement).toBe(button("Go to By sea · Ferry"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("1");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  fireEvent.click(button("Return to Gate"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("2");
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  fireEvent.click(button("Try another path"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("Escape");
  await Promise.resolve();
  expect(position.current).toEqual(origin);
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  expect(document.activeElement).toBe(entry);
});

it("jumps by map, goes back along the chosen path and skips a repointed widget on exit", () => {
  const { focus, position, change } = play([]);
  expect(screen.getByText(/Draw arrows/)).toBeTruthy();
  key("m");
  fireEvent.click(screen.getByRole("button", { name: /Gate/ }));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("ArrowLeft");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  change([ferry, { ...bridge, reference: "Different" }, widget("Gate", 3500)]);
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(position.current?.center.x).toBe(3700);
  key("Home");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("Escape");
  expect(focus).toHaveBeenLastCalledWith(null);
});

it("reads a long page without sending its editor keys or losing its previous place", () => {
  const { entry } = play([]);
  const host = entry.parentElement!;
  host.dataset.currentCanvas = "crossing";
  const card = document.createElement("article");
  card.className = "cv-card";
  card.dataset.cvActive = "";
  card.dataset.cvId = ferry.id;
  const pane = document.createElement("div");
  pane.dataset.testid = "view-markdown";
  Object.defineProperties(pane, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 1600 },
  });
  pane.scrollTop = 50;
  card.append(pane);
  host.append(card);
  key("PageDown");
  expect(pane.scrollTop).toBe(220);
  fireEvent.wheel(screen.getByRole("dialog").querySelector(".cv-play-window")!, { deltaY: 80 });
  expect(pane.scrollTop).toBe(300);
  key("ArrowRight");
  expect(pane.scrollTop).toBe(50);
});

it("drops a withdrawn destination from an open received map and leaves out authoring hints", () => {
  const { change } = play([], true);
  expect(screen.getByText("Following the layout")).toBeTruthy();
  key("m");
  change([ferry]);
  expect(screen.queryByText("Bridge")).toBeNull();
  key("Escape");
  expect(screen.getByRole("dialog", { name: "Play Crossing" })).toBeTruthy();
  expect(screen.queryByText(/Add another widget|Draw arrows/)).toBeNull();
  change([]);
  expect(screen.getByText("No widgets are available to play.")).toBeTruthy();
  fireEvent.click(button("Back to canvas"));
  expect(screen.queryByRole("dialog")).toBeNull();
});
