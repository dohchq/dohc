// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { card, mockStageBounds, renderStage, type StageProps } from "./CanvasStage.testSupport";
import { fileDetails } from "./fileScope";
import { fitCamera } from "./stageGeometry";
import type { Bounds } from "./types";
import { playSound } from "../sound";

vi.mock("../sound", () => ({ playSound: vi.fn() }));

const at = (x: number, y: number): Bounds => ({ x, y, width: 200, height: 100 });
const a = card("a", 100, 100);
const b = card("b", 400, 100);
const c = card("c", 700, 500);

beforeEach(() => {
  mockStageBounds();
  // Without this, a slow run would turn a quick pan into a flick.
  vi.spyOn(Event.prototype, "timeStamp", "get").mockReturnValue(1);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(more: Partial<StageProps> = {}) {
  const view = renderStage([a, b, c], {
    onRemove: vi.fn(),
    renderBody: (p) => <textarea aria-label={"In " + p.id} />,
    ...more,
  });
  const { stage } = view;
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
    ...view,
    drag,
    click: (on: Element, keys = {}) => drag(on, [150, 110], [150, 110], keys).drop(),
    selected: () =>
      [...stage.querySelectorAll<HTMLElement>("[data-cv-selected]")].map((el) => el.dataset.cvId),
    place: (id: string) => screen.getByRole("article", { name: id }).style.transform,
  };
}

const shift = { shiftKey: true };
const selectAll = { key: "a", code: "KeyA", ctrlKey: true };
const newCanvas = () => screen.queryByRole("button", { name: "New private canvas" });

it("previews a private Room draft, skips unsupported widgets and keeps the two shortcuts distinct", () => {
  const onAskInRoom = vi.fn();
  const onNewCanvas = vi.fn();
  const reference = "a".repeat(43);
  const second = "d".repeat(43);
  const placements = [
    { ...a, reference },
    { ...b, reference },
    { ...card("d", 15), reference: second, source: { kind: "file" as const, path: "Decision.md" } },
    { ...c, source: { kind: "room" as const } },
    {
      ...card("web", 20),
      source: {
        kind: "browser" as const,
        profile: "incognito" as const,
        url: "https://example.org",
      },
    },
    { ...card("thread", 30), privateThread: true, source: null },
    { ...card("gone", 40), reference: "g".repeat(43), source: null },
  ];
  const { stage, selected, show } = setup({ placements, onAskInRoom, onNewCanvas });
  fireEvent.keyDown(stage, selectAll);
  const ask = screen.getByRole("button", { name: "Ask in Room" });
  expect(ask.textContent).toContain("2 links");
  for (const skipped of ["Room history", "web pages", "private threads", "unavailable"])
    expect(ask.textContent).toContain(skipped);
  const shortcut = { key: "Enter", ctrlKey: true, shiftKey: true };
  fireEvent.keyDown(screen.getByRole("textbox", { name: "In a" }), shortcut);
  fireEvent.keyDown(stage, { ...shortcut, repeat: true });
  expect(onAskInRoom).not.toHaveBeenCalled();
  fireEvent.keyDown(stage, shortcut);
  expect(onAskInRoom).toHaveBeenCalledExactlyOnceWith([reference, second]);
  expect(onNewCanvas).not.toHaveBeenCalled();
  expect(selected()).toEqual([]);
  fireEvent.keyDown(stage, selectAll);
  show({ onAskInRoom: undefined });
  expect(screen.queryByRole("button", { name: "Ask in Room" })).toBeNull();
  fireEvent.keyDown(stage, shortcut);
  expect(onAskInRoom).toHaveBeenCalledOnce();
  expect(onNewCanvas).not.toHaveBeenCalled();
  expect(newCanvas()).toBeTruthy();
});

it("adds one widget from its menu without a Shift key", () => {
  const onAskInRoom = vi.fn();
  const reference = "a".repeat(43);
  setup({ placements: [{ ...a, reference }], onAskInRoom });
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Ask in Room", hidden: true }));
  expect(onAskInRoom).toHaveBeenCalledExactlyOnceWith([reference]);
});

it("keeps Delete on the held file away from the selected widgets and releases it with Escape", () => {
  const file = {
    ...a,
    source: { kind: "file" as const, path: "A.pdf" },
    reference: "A".repeat(43),
  };
  const { grip, selected, props } = setup({
    placements: [file, b],
    passageContext: {
      directOpen: true,
      channel: { id: "original" },
      workspaceId: "home",
    } as NonNullable<StageProps["passageContext"]>,
  });
  fireEvent.keyDown(grip("a"), { key: "Enter", ...shift });
  fireEvent.click(screen.getByRole("button", { name: "Drag a copy of A.pdf" }));
  const release = screen.getByRole("button", { name: "Release file" });
  fireEvent.keyDown(release, { key: "Delete" });
  expect(props.onRemove).not.toHaveBeenCalled();
  fireEvent.keyDown(release, { key: "Escape" });
  expect(release.isConnected).toBe(false);
  expect(selected()).toEqual(["a"]);
});

it("offers distinct pictures in canvas order only in the open menu, keeping the Shift selection", () => {
  const photo = (id: string, path: string, x: number, expectedObjectId = id) => ({
    ...card(id, x),
    source: { kind: "file" as const, path, expectedObjectId },
  });
  const left = photo("left", "Archive/Light.png", 0);
  const right = photo("right", "canvas-42/Light.png", 300);
  // The original sits exactly on the left picture. Layout order decides which is A.
  const start = photo("start", "Original.png", 0);
  const alias = photo("alias", "Other.png", 900, "start");
  const note = { ...a, source: { kind: "file" as const, path: "Memo.md" } };
  const compareDetails = fileDetails(
    [left.source.path, right.source.path],
    new Map([["canvas-42", "Winter walk"]]),
  );
  const lookup = vi.spyOn(compareDetails, "get");
  const onCompare = vi.fn();
  const { grip, selected, show } = setup({
    placements: [right, note, left, start, alias],
    compareDetails,
    onCompare,
  });
  const original = within(screen.getByRole("article", { name: "start" }));
  const open = () => fireEvent.click(original.getByRole("button", { name: "Widget settings" }));
  const compare = () => screen.queryByRole("menuitem", { name: "Compare with…", hidden: true });
  for (const id of ["start", "right"]) fireEvent.keyDown(grip(id), { key: "Enter", ...shift });
  expect(lookup).not.toHaveBeenCalled();
  open();
  fireEvent.click(compare()!);
  const rows = screen.getAllByRole("menuitem", { hidden: true });
  expect(rows.slice(1).map((row) => row.getAttribute("aria-label"))).toEqual([
    "Light.png · Archive",
    "Light.png · Winter walk",
  ]);
  fireEvent.click(rows[1]!);
  expect(onCompare).toHaveBeenCalledExactlyOnceWith([left, start]);
  expect(selected()).toEqual(["right", "start"]);
  show({ placements: [start, alias, note] });
  open();
  expect(screen.getByRole("menu", { hidden: true })).toBeTruthy();
  expect(compare()).toBeNull();
});

it("fits and tidies the box selection even when another widget is active", () => {
  const onTidy = vi.fn();
  const { stage, drag, selected, props } = setup({ activeId: "c", onTidy });
  drag(stage, [50, 50], [450, 150], shift).drop();
  fireEvent.keyDown(stage, { key: "@", code: "Digit2", shiftKey: true });
  expect(vi.mocked(props.onCamera).mock.lastCall?.[0]).toEqual(
    fitCamera(stage.getBoundingClientRect(), [a, b]),
  );
  expect(selected()).toEqual(["a", "b"]);
  fireEvent.click(screen.getByRole("button", { name: "Tidy 2 widgets" }));
  expect(onTidy).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
});

it("offers the action after a box lands, without starting a pan or clearing the selection", async () => {
  const onNewCanvas = vi.fn();
  const { stage, drag, selected, props } = setup({ onNewCanvas });
  const box = drag(stage, [50, 50], [450, 150], shift);
  expect(newCanvas()).toBeNull();
  box.drop();
  expect(newCanvas()?.textContent).toContain("2 linked");
  await userEvent.click(newCanvas()!);
  expect(onNewCanvas).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
  expect(selected()).toEqual(["a", "b"]);
  expect(props.onCamera).not.toHaveBeenCalled();
  expect(props.onMove).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(newCanvas()).toBeNull();
  expect(document.activeElement).toBe(stage);
});

it("takes Ctrl+Enter only on the selection or paper and exposes a native Tab stop", async () => {
  const onNewCanvas = vi.fn();
  const { stage, grip, props } = setup({ onNewCanvas });
  const create = { key: "Enter", ctrlKey: true };
  fireEvent.keyDown(grip("b"), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(grip("b"), { ...create, repeat: true });
  fireEvent.keyDown(grip("c"), create);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "In b" }), create);
  expect(onNewCanvas).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(grip("b"), create)).toBe(false);
  expect(onNewCanvas).toHaveBeenCalledExactlyOnceWith(["b"]);
  expect(props.onExpand).not.toHaveBeenCalled();
  stage.focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(newCanvas());
  await userEvent.keyboard("{Enter}");
  expect(onNewCanvas).toHaveBeenCalledTimes(2);
});

it("leaves the title below a selected card free for the next Shift-click", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.matches(".cv-selection")
      ? new DOMRect(0, 0, 204, 54)
      : new DOMRect(0, 0, 1280, 800);
  });
  const { grip } = renderStage(
    [card("top", 900, 72, 320, 280), card("below", 900, 368, 320, 280)],
    { onNewCanvas: vi.fn() },
  );
  fireEvent.keyDown(grip("top"), { key: "Enter", shiftKey: true });
  const y = parseFloat(newCanvas()!.parentElement!.style.translate.split(" ")[1]!);
  expect(y).toBeGreaterThan(110);
  expect(y + 54).toBeLessThanOrEqual(368);
});

it("keeps the action on screen above both tab rows while zooming a narrow canvas", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.matches(".cv-selection") ? new DOMRect(0, 0, 240, 60) : new DOMRect(0, 0, 360, 480);
  });
  const { stage, show } = setup({ onNewCanvas: vi.fn() });
  fireEvent.keyDown(stage, selectAll);
  const panel = newCanvas()!.parentElement!;
  expect(panel.style.translate).toBe("108px 280px");
  show({ camera: { x: -300, y: 180, zoom: 0.5 } });
  expect(panel.style.translate).toBe("12px 156px");
});

it("drops stale placements and never revives a hidden canvas's action", () => {
  const onNewCanvas = vi.fn();
  const { stage, show, selected } = setup({ onNewCanvas });
  fireEvent.keyDown(stage, selectAll);
  const stale = newCanvas()!;
  show({ placements: [a, b] });
  show({ placements: [a, b, c] });
  fireEvent.click(stale);
  expect(onNewCanvas).not.toHaveBeenCalled();
  expect(selected()).toEqual(["a", "b"]);
  fireEvent.click(newCanvas()!);
  expect(onNewCanvas).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
  show({ visible: false });
  show({ visible: true });
  expect(newCanvas()).toBeNull();
});

it("explains the boundaries before opening a mixed selection, and never creates an empty canvas", () => {
  const onNewCanvas = vi.fn();
  const { stage, show } = setup({ onNewCanvas });
  const thread = { ...a, privateThread: true, source: null };
  const room = { ...b, source: { kind: "room" as const } };
  const page = {
    ...c,
    source: { kind: "browser" as const, url: "https://example.org", profile: "incognito" as const },
  };
  show({ placements: [thread, room, page, { ...card("d", 10), source: null }] });
  fireEvent.keyDown(stage, selectAll);
  expect(newCanvas()?.textContent).toContain(
    "1 saved address · Fresh Room · Private threads stay here · 1 unavailable",
  );
  fireEvent.click(newCanvas()!);
  expect(onNewCanvas).toHaveBeenCalledExactlyOnceWith(["b", "c"]);
  show({ placements: [thread, room] });
  expect(newCanvas()).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("Private threads stay here");
  fireEvent.keyDown(stage, { key: "Enter", ctrlKey: true });
  expect(onNewCanvas).toHaveBeenCalledOnce();
});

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

it("moves the selection together without snapping to itself or dropping into a tab", () => {
  const { stage, drag, grip, place, props, selected } = setup();
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  const tab = document.createElement("button");
  tab.dataset.cvTab = "fair";
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => tab });
  try {
    // Four pixels short of level with c.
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

it("aligns the far edge of a selection at half zoom and commits one drag from either grip", () => {
  const { stage, drag, grip, place, props } = setup({ camera: { x: 0, y: 0, zoom: 0.5 } });
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  const line = stage.querySelector<HTMLElement>("[data-cv-guide=x]")!;
  // Eight screen pixels short of lining b's right edge up with c's.
  const { to, drop } = drag(grip("a"), [75, 55], [217, 130]);
  expect(place("a")).toBe("translate(400px, 250px)");
  expect(place("b")).toBe("translate(700px, 250px)");
  expect(line.hidden).toBe(false);
  expect(line.style.transform).toBe("translate(450px, 125px) scaleY(175)");
  fireEvent.keyDown(stage, { key: "Control", ctrlKey: true });
  expect(line.hidden).toBe(true);
  expect(place("b")).toBe("translate(684px, 250px)");
  fireEvent.keyUp(stage, { key: "Control" });
  expect(line.hidden).toBe(false);
  fireEvent.pointerCancel(stage, to);
  expect(line.hidden).toBe(true);
  expect(place("a")).toBe("translate(100px, 100px)");
  expect(place("b")).toBe("translate(400px, 100px)");
  drop();
  expect(props.onMove).not.toHaveBeenCalled();

  drag(grip("b"), [225, 55], [367, 130]).drop();
  expect(props.onMove).toHaveBeenCalledExactlyOnceWith(
    [
      { id: "b", from: b.bounds, to: at(700, 250) },
      { id: "a", from: a.bounds, to: at(400, 250) },
    ],
    "drag",
  );
  expect(line.hidden).toBe(true);
});

it("cancels the alignment on Escape and leaves precise arrow nudges to the selection", () => {
  const { stage, drag, grip, props } = setup();
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  const { drop } = drag(grip("a"), [150, 110], [445, 260]);
  fireEvent.keyDown(grip("a"), { key: "Escape" });
  drop();
  expect(stage.querySelector("[data-cv-guide]:not([hidden])")).toBeNull();
  fireEvent.keyDown(grip("a"), { key: "ArrowRight", shiftKey: true });
  expect(props.onMove).toHaveBeenCalledExactlyOnceWith(
    [
      { id: "a", from: a.bounds, to: at(101, 100) },
      { id: "b", from: b.bounds, to: at(401, 100) },
    ],
    "key",
  );
});

it("leaves a widget out of a group drag as soon as it stops being movable", () => {
  const { drag, grip, props, place, show } = setup();
  for (const id of ["a", "b"]) fireEvent.keyDown(grip(id), { key: "Enter", shiftKey: true });
  const { drop } = drag(grip("a"), [150, 110], [445, 260]);
  show({ canMove: (id) => id !== "b" });
  expect(place("b")).toBe("translate(400px, 100px)");
  drop();
  expect(props.onMove).toHaveBeenCalledExactlyOnceWith(
    [{ id: "a", from: a.bounds, to: at(400, 250) }],
    "drag",
  );
});

it("goes on without a widget someone else moves during the drag, and ends when it is the grabbed one", () => {
  const { stage, drag, grip, props, show } = setup();
  fireEvent.keyDown(stage, selectAll);
  const { to, drop } = drag(grip("a"), [150, 110], [150, 160], { ctrlKey: true });
  const elsewhere = card("b", 400, 300);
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
  show({ placements: [card("a", 0, 0), elsewhere, c] });
  fireEvent.pointerUp(stage, to);
  expect(props.onMove).toHaveBeenCalledOnce();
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
