// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InkProps } from "./CanvasInkLayer";
import { CanvasStage } from "./CanvasStage";
import type { Placement } from "./types";

const ink = vi.hoisted(() => ({ fails: false }));
vi.mock("./CanvasInkLayer", async (original) => ({
  ...(await original<typeof import("./CanvasInkLayer")>()),
  CanvasInk: () => {
    if (ink.fails) throw new Error("bad drawing");
    return <div data-testid="ink" />;
  },
}));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  ink.fails = false;
  vi.restoreAllMocks();
});

const bounds = { x: 0, y: 0, width: 500, height: 300 };
const placements: Placement[] = [
  { id: "stock", source: { kind: "app", path: "inventory" }, z: 1, bounds },
  { id: "room", source: { kind: "room" }, z: 2, bounds: { ...bounds, x: 600 } },
];
const broken = { current: false };
const mounts = vi.fn();

function Body({ id }: { id: string }) {
  if (id === "stock" && broken.current) throw new Error("bad list");
  const [mounted] = useState(() => {
    mounts(id);
    return id;
  });
  return <input aria-label={`${mounted} body`} />;
}

function Stage(props: { ink?: InkProps }) {
  return (
    <CanvasStage
      placements={placements}
      camera={{ x: 0, y: 0, zoom: 1 }}
      zoomLabel={{ current: null }}
      activeId="room"
      expandedId={null}
      onFocus={vi.fn()}
      onMove={vi.fn()}
      onCamera={vi.fn()}
      onExpand={vi.fn()}
      onRemove={vi.fn()}
      renderTitle={(p) => p.id}
      renderBody={(p) => <Body id={p.id} />}
      ink={props.ink}
    />
  );
}

it("shows a failed widget's note in its own frame, and tries it again", () => {
  broken.current = false;
  mounts.mockClear();
  const view = render(<Stage />);
  fireEvent.change(screen.getByRole("textbox", { name: "room body" }), {
    target: { value: "typed" },
  });
  broken.current = true;
  view.rerender(<Stage />);

  const failed = screen.getByRole("article", { name: "stock" });
  expect(within(failed).getByRole("alert").textContent).toContain(
    "The rest of the canvas keeps working.",
  );
  expect(within(failed).getByRole("group", { name: "stock" })).toBeTruthy();
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "room body" }).value).toBe("typed");

  broken.current = false;
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  expect(within(failed).getByRole("textbox", { name: "stock body" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mounts.mock.calls.filter(([id]) => id === "room")).toHaveLength(1);
});

it("keeps the canvas when its drawing fails, and lets the person leave Draw", () => {
  broken.current = false;
  const close = vi.fn();
  const inkProps = { ctx: { versionEpoch: 0 }, active: true, close } as unknown as InkProps;
  ink.fails = true;
  render(<Stage ink={inkProps} />);
  expect(screen.getByRole("alert").textContent).toBe("The drawing ran into a problem.");
  expect(screen.getByRole("textbox", { name: "room body" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Done drawing" }));
  expect(close).toHaveBeenCalledOnce();

  ink.fails = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByTestId("ink")).toBeTruthy();
});
