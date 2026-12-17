// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasFooter, createMarkdown } from "./CanvasFooter";
import { holdTypeAhead, takeTypeAhead, type TypeAheadHold } from "./typeAhead";
import type { CanvasContext } from "./types";

afterEach(() => {
  cleanup();
  // A press ends any hold a test left.
  fireEvent.pointerDown(document.body);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function context(createWorkspaceFile: () => Promise<{ path: string }>) {
  vi.stubGlobal("dohcDesktop", { platform: "darwin", createWorkspaceFile });
  return {
    workspaceId: "ws",
    folder: "canvas-1",
    files: [],
    folders: [],
    open: vi.fn(),
    refresh: vi.fn(),
    report: vi.fn(),
  } as unknown as CanvasContext & { open: ReturnType<typeof vi.fn> };
}

function type(text: string) {
  for (const key of text) fireEvent.keyDown(document.body, { key });
}

it("keeps what is typed while a new note is created, away from the canvas", async () => {
  let created!: (file: { path: string }) => void;
  const ctx = context(() => new Promise((resolve) => (created = resolve)));
  const canvas = vi.fn();
  window.addEventListener("keydown", canvas);
  try {
    const creating = createMarkdown(ctx);
    type("Pick");
    fireEvent.keyDown(document.body, { key: "x" });
    fireEvent.keyDown(document.body, { key: "Backspace" });
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    type(" up");
    created({ path: "canvas-1/Untitled.md" });
    await creating;
    expect(ctx.open).toHaveBeenCalledWith(
      { kind: "file", path: "canvas-1/Untitled.md" },
      undefined,
      "edit",
      expect.anything(),
    );
    const hold = ctx.open.mock.calls[0]![3] as TypeAheadHold;
    // The editor is still loading, so typing still waits for it.
    type(" prints");
    expect(canvas.mock.calls.map(([event]) => (event as KeyboardEvent).key)).toEqual(["k"]);
    expect(takeTypeAhead(hold)).toBe("Pick up prints");
    type("!");
    expect(canvas).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("keydown", canvas);
  }
});

it("lets go of typing when creation fails, after a press elsewhere, in a field, or after five seconds", async () => {
  vi.useFakeTimers();
  const failing = context(async () => {
    throw new Error("disk full");
  });
  await createMarkdown(failing);
  expect(failing.report).toHaveBeenCalledOnce();
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);

  const ctx = context(() => new Promise(() => undefined));
  void createMarkdown(ctx);
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(false);
  fireEvent.pointerDown(document.body);
  expect(fireEvent.keyDown(document.body, { key: "b" })).toBe(true);

  // Search opened meanwhile: its field gets what is typed there.
  void createMarkdown(ctx);
  const search = document.body.appendChild(document.createElement("input"));
  expect(fireEvent.keyDown(search, { key: "d" })).toBe(true);
  expect(fireEvent.keyDown(document.body, { key: "e" })).toBe(true);
  search.remove();

  void createMarkdown(ctx);
  vi.advanceTimersByTime(5_000);
  expect(fireEvent.keyDown(document.body, { key: "c" })).toBe(true);
});

it("lets no earlier note take or end a newer note's typing", async () => {
  let fail!: (error: Error) => void;
  const earlier = context(() => new Promise((_, reject) => (fail = reject)));
  const creating = createMarkdown(earlier);
  const older = holdTypeAhead();
  const newer = holdTypeAhead();
  type("Pi");
  expect(takeTypeAhead(older)).toBe("");
  fail(new Error("disk full"));
  await creating;
  type("ck");
  expect(takeTypeAhead(newer)).toBe("Pick");
});

it("tells a note placed after a newer one started that the newer one takes focus", async () => {
  let created!: (file: { path: string }) => void;
  const ctx = context(() => new Promise((resolve) => (created = resolve)));
  const creating = createMarkdown(ctx);
  const newer = holdTypeAhead();
  created({ path: "canvas-1/Untitled.md" });
  await creating;
  expect((ctx.open.mock.calls[0]![3] as TypeAheadHold).replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

it("tells an earlier note it was replaced even when a press ended its typing first", () => {
  const older = holdTypeAhead();
  // Clicking Markdown again presses before the newer note asks for typing.
  fireEvent.pointerDown(document.body);
  const newer = holdTypeAhead();
  expect(older.replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

const tabs = ["Shop", "Print fair", "Stock"].map((title) => ({
  id: title,
  title,
  style: "Paper" as const,
  pinned: false,
  actions: () => [],
}));

function setup(focusMode = false) {
  // jsdom has no layout to scroll the current tab into.
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  render(
    <CanvasFooter
      ctx={{ title: "Shop" } as CanvasContext}
      id="Shop"
      tabs={tabs}
      picker={null}
      createLabel="New canvas"
      moveCanvas={vi.fn()}
      select={vi.fn()}
      create={vi.fn()}
      creating={false}
      add={vi.fn()}
      expanded={false}
      focusMode={focusMode}
      toggleFocus={vi.fn()}
    >
      {null}
    </CanvasFooter>,
  );
  return { nav: screen.getByRole("navigation", { name: "Open canvases" }), scrollIntoView };
}

it("scrolls an overflowing tab row sideways with a mouse wheel", () => {
  const { nav } = setup();
  Object.defineProperties(nav, {
    scrollWidth: { value: 900, configurable: true },
    clientWidth: { value: 300, configurable: true },
  });
  expect(fireEvent.wheel(nav, { deltaY: 120 })).toBe(false);
  expect(nav.scrollLeft).toBe(120);
  // A trackpad's sideways swipe already scrolls the row.
  expect(fireEvent.wheel(nav, { deltaX: 40, deltaY: 10 })).toBe(true);
  expect(nav.scrollLeft).toBe(120);
  Object.defineProperty(nav, "scrollWidth", { value: 300 });
  expect(fireEvent.wheel(nav, { deltaY: 120 })).toBe(true);
});

it("keeps the drop marker while dragging over a tab's own label", () => {
  setup();
  const [shop, fair] = screen.getAllByRole("button", { name: /Shop|Print fair/ });
  fireEvent.dragStart(shop!, { dataTransfer: { effectAllowed: "" } });
  fireEvent.dragOver(fair!);
  expect(fair!.dataset.drop).toBe("after");
  // jsdom has no DragEvent, so send one that keeps its relatedTarget.
  const leave = (to: Element | null) =>
    fireEvent(fair!, new MouseEvent("dragleave", { bubbles: true, relatedTarget: to }));
  leave(fair!.querySelector("span"));
  expect(fair!.dataset.drop).toBe("after");
  leave(document.body);
  expect(fair!.dataset.drop).toBeUndefined();
});

it("scrolls the current tab back into view when the focus-mode strip collapses", () => {
  const { nav, scrollIntoView } = setup(true);
  const strip = nav.closest(".cv-strip")!;
  scrollIntoView.mockClear();
  fireEvent.pointerLeave(strip);
  expect(scrollIntoView).toHaveBeenCalledOnce();
  // Leaving while another tab holds focus keeps that tab in view until focus leaves the strip.
  scrollIntoView.mockClear();
  const fair = screen.getByRole("button", { name: "Print fair" });
  fair.focus();
  fireEvent.pointerLeave(strip);
  expect(scrollIntoView).not.toHaveBeenCalled();
  fireEvent.blur(fair, { relatedTarget: document.body });
  expect(scrollIntoView).toHaveBeenCalledOnce();
});
