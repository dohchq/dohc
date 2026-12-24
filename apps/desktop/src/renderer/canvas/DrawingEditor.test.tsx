// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useEffect } from "react";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import DrawingEditor, { type DrawingEditorProps } from "./DrawingEditor";
import { liveInk } from "./canvasInk";
import { canvasMark } from "./drawingScene";
import { arrowMark, edit, mark } from "./drawingScene.fixture";
import type { CameraLink, Placement } from "./types";

type Increment = { type: string; change: { elements: Record<string, unknown> } };
type FakeProps = {
  onInitialize(api: unknown): void;
  onIncrement(increment: Increment): void;
  onChange(elements: unknown[], state: unknown): void;
  onDuplicate(next: { id: string; type: string }[]): { id: string }[] | void;
};
const excalidraw = vi.hoisted(() => ({
  elements: [] as unknown[],
  files: {} as Record<string, unknown>,
  state: {} as Record<string, unknown>,
  // Excalidraw renumbers marks that share a place in the order.
  renumber: (elements: unknown[]) => elements,
  props: null as unknown,
  keys: [] as string[],
}));
vi.mock("@excalidraw/excalidraw", () => ({
  CaptureUpdateAction: { NEVER: "NEVER" },
  restoreElements: (elements: unknown[]) => elements,
  Excalidraw: function FakeExcalidraw(props: FakeProps) {
    excalidraw.props = props;
    useEffect(
      () =>
        props.onInitialize({
          isDestroyed: false,
          getAppState: () => excalidraw.state,
          getSceneElementsIncludingDeleted: () => excalidraw.elements,
          getSceneElements: () =>
            (excalidraw.elements as ElementSnapshot[]).filter((e) => !e.isDeleted),
          getFiles: () => excalidraw.files,
          addFiles: () => {},
          setActiveTool: () => {},
          updateScene: (scene: { elements?: unknown[]; appState?: object }) => {
            if (scene.elements) excalidraw.elements = excalidraw.renumber(scene.elements);
            Object.assign(excalidraw.state, scene.appState);
          },
        }),
      [],
    );
    return (
      <div
        className="excalidraw"
        tabIndex={-1}
        onKeyDown={(event) => void excalidraw.keys.push(event.key)}
      />
    );
  },
}));

const folder = "Fair";
const stock: Placement = {
  id: "stock",
  source: { kind: "app", path: "inventory" },
  z: 1,
  bounds: { x: 10, y: 20, width: 300, height: 200 },
};
const camera: CameraLink = {
  get: () => ({ x: 0, y: 0, zoom: 1 }),
  subscribe: () => () => {},
  follow: () => {},
};
const selecting = {
  activeTool: { type: "selection" },
  preferredSelectionTool: { type: "selection" },
  selectedElementIds: {},
  scrollX: 0,
  scrollY: 0,
  zoom: { value: 1 },
  errorMessage: null,
};

let doc: Y.Doc;
const onFirst = vi.fn<DrawingEditorProps["onFirst"]>(async () => true);
const onStoring = vi.fn();
const close = vi.fn();
const inEditor = () => excalidraw.elements as ElementSnapshot[];

beforeEach(() => {
  doc = new Y.Doc();
  excalidraw.elements = [];
  excalidraw.files = {};
  excalidraw.state = { ...selecting };
  excalidraw.renumber = (elements) => elements;
  excalidraw.keys = [];
  onFirst.mockClear();
  onStoring.mockClear();
  close.mockClear();
});
afterEach(() => {
  cleanup();
  doc.destroy();
});

const stage = (session: DrawingEditorProps["session"]) => (
  <div className="cv-stage" tabIndex={-1}>
    <DrawingEditor
      session={session}
      onFirst={onFirst}
      store={{
        readArtifactAsset: () => Promise.reject(Error("none")),
        addImage: async () => ({ status: "unavailable" }),
        flushPendingLocalUpdates: async () => {},
      }}
      files={{}}
      folder={folder}
      placements={[stock]}
      camera={camera}
      theme="light"
      active
      writable
      onReady={() => {}}
      onNear={() => {}}
      onStoring={onStoring}
      onError={(error) => {
        throw error;
      }}
      close={close}
    />
  </div>
);
function open(session: DrawingEditorProps["session"]) {
  render(stage(session));
  return document.querySelector<HTMLElement>(".excalidraw")!;
}
// Someone finishes drawing or changing these marks.
const draw = (...elements: ElementSnapshot[]) =>
  act(async () => {
    const ids = new Set(elements.map((e) => e.id));
    excalidraw.elements = [...inEditor().filter((e) => !ids.has(e.id)), ...elements];
    (excalidraw.props as FakeProps).onIncrement({
      type: "durable",
      change: { elements: Object.fromEntries(elements.map((e) => [e.id, e])) },
    });
  });

it("goes on from the attached arrow while the drawing's file is being made", async () => {
  open(null);
  const arrow = arrowMark([312, 100], [600, 100]);
  await draw(arrow);
  const [first] = onFirst.mock.lastCall![0];
  expect(canvasMark(first!, folder)?.start?.id).toBe("stock");
  // An undo makes the next version, which has to come after the one being saved.
  expect(inEditor()[0]).toMatchObject({
    version: first!.version,
    versionNonce: first!.versionNonce,
  });
});

it("makes the drawing's file for an image pasted from another drawing", async () => {
  open(null);
  excalidraw.files = { leaf: { id: "leaf", dataURL: "data:image/png;base64,AA==" } };
  await draw(mark("image", { fileId: "leaf", status: "saved" }));
  expect(onFirst).toHaveBeenLastCalledWith([], true);
});

it("says when the first marks are gone again before they were saved", async () => {
  open(null);
  const box = mark("rectangle");
  await draw(box);
  expect(onFirst).toHaveBeenLastCalledWith([box], true);
  await draw(edit(box, { isDeleted: true }));
  expect(onFirst).toHaveBeenLastCalledWith([], false);
});

it("adds the first marks to a drawing that arrives before they have a file", async () => {
  const synced = mark("ellipse", { x: 900, y: 0 });
  const arriving = liveInk(doc, folder);
  arriving.write([synced]);
  const { rerender } = render(stage(null));
  const box = mark("rectangle");
  await draw(box);
  await act(async () => rerender(stage(arriving)));
  const both = [box.id, synced.id].sort();
  expect(
    arriving
      .current()
      .map((e) => e.id)
      .sort(),
  ).toEqual(both);
  expect(
    inEditor()
      .map((e) => e.id)
      .sort(),
  ).toEqual(both);
});

it("saves marks moved with the arrow keys", async () => {
  const session = liveInk(doc, folder);
  const box = mark("rectangle", { y: 300 });
  session.write([box]);
  const surface = open(session);
  // Excalidraw moves them without saying a change is complete.
  excalidraw.elements = [edit(inEditor()[0]!, { y: 350 })];
  fireEvent.keyUp(surface, { key: "ArrowDown" });
  expect(session.element(box.id)?.y).toBe(350);
});

it("takes a change made elsewhere to a mark that Excalidraw only renumbered", async () => {
  const session = liveInk(doc, folder);
  const [a, b] = [mark("rectangle"), mark("rectangle")];
  session.write([a, b]);
  excalidraw.renumber = (elements) =>
    (elements as ElementSnapshot[]).map((e) =>
      e.id === b.id && e.version === 1 ? { ...e, index: "b01", version: 2, versionNonce: 0 } : e,
    );
  open(session);
  await act(async () => session.write([edit(b, { x: 700 })]));
  expect(inEditor().find((e) => e.id === b.id)?.x).toBe(700);
});

it("leaves Draw on Escape from the lasso, but not while an error is showing", () => {
  const surface = open(liveInk(doc, folder));
  excalidraw.state = { ...selecting, errorMessage: "This image is too large." };
  fireEvent.keyDown(surface, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  expect(excalidraw.state.errorMessage).toBeNull();
  excalidraw.state = {
    ...selecting,
    activeTool: { type: "lasso" },
    preferredSelectionTool: { type: "lasso" },
  };
  fireEvent.keyDown(surface, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("draws with keys pressed nowhere, unless a dialog is open or the canvas took them", () => {
  open(liveInk(doc, folder));
  fireEvent.keyDown(document.body, { key: "r" });
  expect(excalidraw.keys).toEqual(["r"]);
  const taken = new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true });
  taken.preventDefault();
  document.body.dispatchEvent(taken);
  const dialog = document.createElement("div");
  dialog.setAttribute("aria-modal", "true");
  document.body.append(dialog);
  (document.activeElement as HTMLElement).blur();
  fireEvent.keyDown(document.body, { key: "a" });
  dialog.remove();
  expect(excalidraw.keys).toEqual(["r"]);
});

it("keeps Excalidraw's own saving, opening and exporting shut", () => {
  const surface = open(liveInk(doc, folder));
  for (const [key, shiftKey] of [
    ["s", false],
    ["S", true],
    ["E", true],
    ["o", false],
  ] as const)
    fireEvent.keyDown(surface, { key, shiftKey, ctrlKey: true });
  expect(excalidraw.keys).toEqual([]);
  fireEvent.keyDown(surface, { key: "z", ctrlKey: true });
  expect(excalidraw.keys).toEqual(["z"]);
});

it("leaves web frames out of everything pasted, dropped or copied", () => {
  open(liveInk(doc, folder));
  const kept = (excalidraw.props as FakeProps).onDuplicate([
    { id: "a", type: "rectangle" },
    { id: "b", type: "iframe" },
    { id: "c", type: "magicframe" },
  ]);
  expect(kept?.map((e) => e.id)).toEqual(["a"]);
});

it("says while an image in the editor is not in the drawing yet", async () => {
  const session = liveInk(doc, folder);
  open(session);
  excalidraw.state.viewBackgroundColor = "transparent";
  const changed = () =>
    act(async () => (excalidraw.props as FakeProps).onChange([], excalidraw.state));
  await changed();
  expect(onStoring).not.toHaveBeenCalled();
  const image = mark("image", { fileId: null });
  excalidraw.elements = [image];
  await changed();
  expect(onStoring).toHaveBeenLastCalledWith(true);
  session.write([{ ...image, fileId: "leaf" }]);
  await changed();
  expect(onStoring).toHaveBeenLastCalledWith(false);
});

it("keeps its size while an image is stored on a canvas someone has left", async () => {
  open(liveInk(doc, folder));
  const resized = (width: number, height: number) =>
    act(async () => {
      Object.assign(excalidraw.state, { width, height, viewBackgroundColor: "transparent" });
      (excalidraw.props as FakeProps).onChange([], excalidraw.state);
    });
  await resized(800, 600);
  await resized(0, 0);
  expect(excalidraw.state).toMatchObject({ width: 0, height: 0 });
  await resized(800, 600);
  excalidraw.elements = [mark("image", { fileId: null })];
  await resized(0, 0);
  expect(excalidraw.state).toMatchObject({ width: 800, height: 600 });
});

it("doesn't take a saved image for one still being stored when its drawing is gone", async () => {
  const session = liveInk(doc, folder);
  session.write([mark("image", { fileId: "leaf" })]);
  const { rerender } = render(stage(session));
  expect(inEditor()).toHaveLength(1);
  rerender(stage(null));
  await act(async () =>
    (excalidraw.props as FakeProps).onChange([], {
      ...excalidraw.state,
      viewBackgroundColor: "transparent",
    }),
  );
  expect(onStoring).not.toHaveBeenCalled();
});

it("has no size to go back to on a canvas that was never shown", async () => {
  open(liveInk(doc, folder));
  excalidraw.elements = [mark("image", { fileId: null })];
  const hidden = { ...excalidraw.state, width: 0, height: 0, viewBackgroundColor: "transparent" };
  await act(async () => (excalidraw.props as FakeProps).onChange([], hidden));
  // Setting the same empty size again would answer itself forever.
  expect(excalidraw.state).not.toHaveProperty("height");
});
