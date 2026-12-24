// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasStage } from "./CanvasStage";
import { holdTypeAhead } from "./typeAhead";
import type { Bounds, Placement } from "./types";
import { playSound } from "../sound";

vi.mock("../sound", () => ({ playSound: vi.fn() }));

type Props = ComponentProps<typeof CanvasStage>;
const at = (x: number, y: number): Bounds => ({ x, y, width: 200, height: 100 });
const card = (id: string, bounds: Bounds, z = 1): Placement => ({
  id,
  source: { kind: "app", path: id },
  z,
  bounds,
});
const a = card("a", at(100, 100));
const b = card("b", at(400, 100));
const c = card("c", at(700, 500));

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1000, 800),
  );
  // Without this, a slow run would turn a quick pan into a flick.
  vi.spyOn(Event.prototype, "timeStamp", "get").mockReturnValue(1);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(more: Partial<Props> = {}) {
  let props: Props = {
    placements: [a, b, c],
    camera: { x: 0, y: 0, zoom: 1 },
    activeId: null,
    expandedId: null,
    onCamera: vi.fn(),
    onFocus: vi.fn(),
    onMove: vi.fn(),
    onExpand: vi.fn(),
    onRemove: vi.fn(),
    onNewNote: vi.fn(),
    renderTitle: (p) => p.id,
    renderBody: (p) => <textarea aria-label={"In " + p.id} />,
    ...more,
  };
  const { rerender } = render(<CanvasStage {...props} />);
  const stage = screen.getByRole("region", { name: "Canvas" });
  const drag = (
    on: Element,
    [x, y]: readonly [number, number],
    [toX, toY]: readonly [number, number],
    keys: { shiftKey?: boolean; ctrlKey?: boolean } = {},
  ) => {
    const press = { pointerId: 3, button: 0, clientX: x, clientY: y, ...keys };
    const to = { ...press, clientX: toX, clientY: toY };
    fireEvent.pointerDown(on, press);
    fireEvent.pointerMove(stage, to);
    return { to, drop: () => fireEvent.pointerUp(stage, to) };
  };
  return {
    props,
    stage,
    drag,
    grip: (id: string) => screen.getByRole("group", { name: id }),
    click: (on: Element, keys = {}) => drag(on, [150, 110], [150, 110], keys).drop(),
    show: (next: Partial<Props>) => {
      props = { ...props, ...next };
      rerender(<CanvasStage {...props} />);
    },
    selected: () =>
      [...stage.querySelectorAll<HTMLElement>("[data-cv-selected]")].map((el) => el.dataset.cvId),
    place: (id: string) => screen.getByRole("article", { name: id }).style.transform,
  };
}

const shift = { shiftKey: true };
const selectAll = { key: "a", code: "KeyA", ctrlKey: true };

it("selects the widgets a Shift drag on the paper touches, adding to the selection", () => {
  const { stage, drag, selected, props, click, grip } = setup();
  const box = drag(stage, [50, 50], [130, 130], shift);
  expect(stage.querySelector<HTMLElement>(".cv-box")!.hidden).toBe(false);
  expect(selected()).toEqual(["a"]);
  box.drop();
  expect(stage.querySelector<HTMLElement>(".cv-box")!.hidden).toBe(true);
  drag(stage, [650, 480], [720, 520], shift).drop();
  expect(selected()).toEqual(["a", "c"]);
  expect(grip("a").getAttribute("aria-current")).toBe("true");
  expect(props.onCamera).not.toHaveBeenCalled();

  // An interrupted box changes nothing, and neither does a pan. A click on the paper clears it.
  const { to } = drag(stage, [350, 50], [450, 150], shift);
  expect(selected()).toEqual(["a", "b", "c"]);
  fireEvent.pointerCancel(stage, to);
  expect(selected()).toEqual(["a", "c"]);
  drag(stage, [50, 50], [90, 90]).drop();
  expect(props.onCamera).toHaveBeenCalled();
  expect(selected()).toEqual(["a", "c"]);
  click(stage);
  expect(selected()).toEqual([]);
});

it("adds or takes out one widget with Shift and a click or Enter, when it is let go", () => {
  const { stage, drag, grip, selected, props } = setup();
  const press = drag(grip("a"), [150, 110], [151, 110], shift);
  expect(selected()).toEqual([]);
  press.drop();
  expect(selected()).toEqual(["a"]);
  fireEvent.keyDown(grip("b"), { key: "Enter", shiftKey: true });
  expect(selected()).toEqual(["a", "b"]);
  drag(grip("a"), [150, 110], [150, 110], shift).drop();
  expect(selected()).toEqual(["b"]);
  expect(props.onMove).not.toHaveBeenCalled();

  fireEvent.doubleClick(grip("a"), shift);
  fireEvent.doubleClick(stage, shift);
  expect(props.onExpand).not.toHaveBeenCalled();
  expect(props.onNewNote).not.toHaveBeenCalled();
  // Working in another widget ends the selection.
  fireEvent.pointerDown(screen.getByRole("textbox", { name: "In c" }), { button: 0 });
  expect(selected()).toEqual([]);
});

it("selects everything from the canvas, and leaves Select all in a text field alone", () => {
  const { stage, selected, show } = setup();
  expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "In a" }), selectAll)).toBe(true);
  expect(selected()).toEqual([]);
  expect(fireEvent.keyDown(document.body, selectAll)).toBe(false);
  expect(selected()).toEqual(["a", "b", "c"]);
  expect(document.activeElement).toBe(stage);
  show({ visible: false });
  show({ visible: true });
  expect(selected()).toEqual([]);
});

it("moves the selection together, lining up only the grabbed widget with the others", () => {
  const { stage, drag, grip, place, props, selected } = setup();
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  const tab = document.createElement("button");
  tab.dataset.cvTab = "fair";
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => tab });
  try {
    // Four pixels short of level with c. b would line up with nothing, and a not with b.
    const { drop } = drag(grip("a"), [150, 110], [150 + 10, 110 + 396]);
    expect(place("a")).toBe("translate(110px, 500px)");
    expect(place("b")).toBe("translate(410px, 500px)");
    // Several widgets don't drop into a tab.
    expect(tab.hasAttribute("data-cv-reuse")).toBe(false);
    drop();
  } finally {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
  expect(props.onMove).toHaveBeenCalledExactlyOnceWith(
    [
      { id: "a", from: a.bounds, to: at(110, 500) },
      { id: "b", from: b.bounds, to: at(410, 500) },
    ],
    "drag",
  );
  expect(selected()).toEqual(["a", "b"]);
  // A click on one of them is an ordinary click.
  drag(grip("a"), [150, 110], [150, 110]).drop();
  expect(selected()).toEqual([]);
  expect(stage.contains(document.activeElement)).toBe(true);
});

it("goes on without a widget someone else moves during the drag, and ends when it is the grabbed one", () => {
  const { stage, drag, grip, props, show } = setup();
  fireEvent.keyDown(stage, selectAll);
  const { to, drop } = drag(grip("a"), [150, 110], [150, 160], { ctrlKey: true });
  const elsewhere = card("b", at(400, 300));
  show({ placements: [a, elsewhere, c] });
  drop();
  expect(props.onMove).toHaveBeenCalledExactlyOnceWith(
    [
      { id: "a", from: a.bounds, to: at(100, 150) },
      { id: "c", from: c.bounds, to: at(700, 550) },
    ],
    "drag",
  );
  drag(grip("a"), [150, 110], [150, 160], { ctrlKey: true });
  show({ placements: [card("a", at(0, 0)), elsewhere, c] });
  fireEvent.pointerUp(stage, to);
  expect(props.onMove).toHaveBeenCalledOnce();
});

it("moves the selection with the arrow keys from the paper or one of its title bars, and resizes only one", () => {
  const { stage, grip, props } = setup();
  const move = vi.mocked(props.onMove!);
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(stage, { key: "ArrowRight" });
  const both = [
    { id: "a", from: a.bounds, to: at(108, 100) },
    { id: "b", from: b.bounds, to: at(408, 100) },
  ];
  expect(move).toHaveBeenLastCalledWith(both, "key");
  fireEvent.keyDown(grip("b"), { key: "ArrowDown", shiftKey: true });
  expect(move.mock.lastCall![0].map((m) => m.to)).toEqual([at(100, 101), at(400, 101)]);
  fireEvent.keyDown(grip("b"), { key: "ArrowDown", altKey: true });
  expect(move.mock.lastCall![0].map((m) => m.id)).toEqual(["b"]);
  fireEvent.keyDown(grip("c"), { key: "ArrowDown" });
  expect(move.mock.lastCall![0].map((m) => m.id)).toEqual(["a", "b"]);
  // One just taken out of the selection has focus, and stays.
  fireEvent.keyDown(grip("b"), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(grip("b"), { key: "ArrowDown" });
  expect(move.mock.lastCall![0].map((m) => m.id)).toEqual(["a"]);
  fireEvent.keyDown(grip("a"), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(grip("b"), { key: "ArrowDown" });
  expect(move.mock.lastCall![0].map((m) => m.id)).toEqual(["b"]);
  expect(props.onCamera).not.toHaveBeenCalled();
});

it("clears on a click that slips, and on a press inside a widget, and moves nothing", () => {
  const { stage, grip, selected, drag, props } = setup();
  fireEvent.keyDown(stage, selectAll);
  drag(grip("a"), [150, 110], [153, 110]).drop();
  expect(selected()).toEqual([]);
  expect(props.onMove).not.toHaveBeenCalled();
  for (const keys of [{}, shift]) {
    fireEvent.keyDown(stage, selectAll);
    fireEvent.pointerDown(screen.getByRole("textbox", { name: "In a" }), { button: 0, ...keys });
    expect(selected()).toEqual([]);
  }
});

it("has no selection while a widget is expanded, and Shift+Enter restores it", () => {
  const { stage, grip, selected, show, props } = setup();
  fireEvent.keyDown(stage, selectAll);
  show({ expandedId: "a" });
  expect(selected()).toEqual([]);
  fireEvent.keyDown(grip("a"), { key: "Enter", shiftKey: true });
  expect(selected()).toEqual([]);
  expect(props.onExpand).toHaveBeenLastCalledWith("a");
  show({ expandedId: null });
  expect(selected()).toEqual([]);
});

it("hears its keys from the buttons around the canvas too, but not from their menus", () => {
  const { stage, selected, props } = setup();
  const footer = document.body.appendChild(document.createElement("div"));
  footer.className = "cv-footer";
  const zoom = footer.appendChild(document.createElement("button"));
  const list = footer.appendChild(document.createElement("button"));
  const menu = footer.appendChild(document.createElement("div"));
  menu.setAttribute("role", "menu");
  const item = menu.appendChild(document.createElement("button"));
  try {
    expect(fireEvent.keyDown(item, selectAll)).toBe(true);
    expect(selected()).toEqual([]);
    zoom.focus();
    expect(fireEvent.keyDown(zoom, selectAll)).toBe(false);
    expect(selected()).toEqual(["a", "b", "c"]);
    expect(document.activeElement).toBe(stage);
    // Space still presses the button.
    expect(fireEvent.keyDown(zoom, { key: " ", code: "Space" })).toBe(true);
    expect(fireEvent.keyDown(zoom, { key: "Delete" })).toBe(false);
    expect(props.onRemove).toHaveBeenCalledExactlyOnceWith(["a", "b", "c"], "key");
    // Escape closes an open list first.
    list.setAttribute("aria-expanded", "true");
    fireEvent.keyDown(list, { key: "Escape" });
    expect(selected()).toEqual(["a", "b", "c"]);
    fireEvent.keyDown(zoom, { key: "Escape" });
    expect(selected()).toEqual([]);
  } finally {
    footer.remove();
  }
});

it("leaves the widgets alone while typing is held for a new note", () => {
  const { stage, selected, props } = setup();
  fireEvent.keyDown(stage, selectAll);
  const hold = holdTypeAhead();
  fireEvent.keyDown(stage, { key: "Delete" });
  fireEvent.keyDown(stage, { key: "ArrowRight" });
  expect(props.onRemove).not.toHaveBeenCalled();
  expect(props.onMove).not.toHaveBeenCalled();
  hold.end();
  fireEvent.keyDown(stage, { key: "Escape" });
  const next = holdTypeAhead();
  fireEvent.keyDown(stage, selectAll);
  next.end();
  expect(selected()).toEqual([]);
});

it("clears the selection with Escape before the shell hears it", () => {
  const { stage, selected } = setup();
  const shell = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
  window.addEventListener("keydown", shell);
  try {
    for (const from of [stage, document.body]) {
      fireEvent.keyDown(stage, selectAll);
      shell.mockClear();
      fireEvent.keyDown(from, { key: "Escape" });
      expect(selected()).toEqual([]);
      expect(shell.mock.results.every((r) => r.value === true)).toBe(true);
      shell.mockClear();
      fireEvent.keyDown(from, { key: "Escape" });
      expect(shell).toHaveReturnedWith(false);
    }
  } finally {
    window.removeEventListener("keydown", shell);
  }
});

it("keeps the selection when Escape ends a look at the whole canvas", () => {
  vi.useFakeTimers();
  try {
    const { stage, selected } = setup();
    fireEvent.keyDown(stage, selectAll);
    fireEvent.keyDown(stage, { key: "z", code: "KeyZ" });
    vi.advanceTimersByTime(400);
    expect(stage.hasAttribute("data-cv-peek")).toBe(true);
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(stage.hasAttribute("data-cv-peek")).toBe(false);
    expect(selected()).toEqual(["a", "b", "c"]);
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(selected()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("removes the selection with one key, but not while typing or where nothing can be removed", () => {
  const { stage, grip, props, show } = setup();
  for (const id of ["a", "c"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "In a" }), { key: "Backspace" });
  expect(props.onRemove).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(stage, { key: "Delete" })).toBe(false);
  expect(props.onRemove).toHaveBeenCalledExactlyOnceWith(["a", "c"], "key");
  show({ onRemove: undefined });
  expect(fireEvent.keyDown(stage, { key: "Backspace" })).toBe(true);
});

it("selects only widgets that can move, and none on a canvas that only shows", () => {
  const { stage, grip, selected, drag, show, props } = setup({ canMove: (id) => id !== "b" });
  fireEvent.keyDown(stage, selectAll);
  expect(selected()).toEqual(["a", "c"]);
  drag(grip("b"), [450, 110], [450, 110], shift).drop();
  expect(selected()).toEqual(["a", "c"]);
  show({ onMove: undefined });
  expect(selected()).toEqual([]);
  expect(fireEvent.keyDown(stage, selectAll)).toBe(true);
  drag(stage, [50, 50], [900, 700], shift).drop();
  expect(selected()).toEqual([]);
  expect(props.onCamera).toHaveBeenCalled();
});

it("sounds one drop for a whole selection, and none for making it", () => {
  const { stage, drag, grip, click, selected } = setup();
  const played = vi.mocked(playSound);
  played.mockClear();
  drag(stage, [50, 50], [450, 150], shift).drop();
  click(grip("c"), shift);
  expect(selected()).toEqual(["a", "b", "c"]);
  expect(played).not.toHaveBeenCalled();
  drag(grip("a"), [150, 110], [190, 170], { ctrlKey: true }).drop();
  expect(played.mock.calls).toEqual([["drop"]]);
});
