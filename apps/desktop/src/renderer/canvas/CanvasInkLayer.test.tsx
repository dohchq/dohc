// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useImperativeHandle } from "react";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { planDrawingEdit } from "@dohc/excalidraw-scene/agent";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "../pendingEditorDrafts";
import { CanvasInk } from "./CanvasInkLayer";
import { liveInk } from "./canvasInk";
import { ArrowEnds } from "./drawingScene";
import { arrowMark, edit, mark } from "./drawingScene.fixture";
import type { DrawingEditorHandle, DrawingEditorProps } from "./DrawingEditor";
import type { Layout } from "../../canvasLayout";
import type { Bounds, CameraLink, CanvasContext, Placement } from "./types";

const drawing = vi.hoisted(() => ({
  picture:
    vi.fn<
      (
        elements: readonly { id: string }[],
        theme: string,
        files: Readonly<Record<string, { dataURL: string }>>,
      ) => Promise<SVGSVGElement>
    >(),
  image: vi.fn(async (..._: unknown[]) => new Uint8Array([1])),
}));
vi.mock("./drawingRender", () => ({
  drawingPicture: drawing.picture,
  selectionImage: drawing.image,
}));
const editor = vi.hoisted(() => ({
  props: null as unknown,
  mounted: 0,
  flush: vi.fn(),
  selected: { ids: new Set<string>() } as ReturnType<DrawingEditorHandle["selected"]>,
}));
vi.mock("./DrawingEditor", () => ({
  default: function FakeEditor(props: DrawingEditorProps) {
    editor.props = props;
    useImperativeHandle(props.ref, () => ({
      flush: editor.flush,
      selected: () => editor.selected,
    }));
    const { onReady } = props;
    useEffect(() => {
      editor.mounted += 1;
      onReady();
    }, []);
    return <div className="cv-draw" />;
  },
}));
vi.mock("../workbench/chatAttachments", () => ({
  addChatFiles: async () => ({ paths: ["Fair/Selection.png"] }),
}));
const files = vi.hoisted(() => ({ create: vi.fn(async (_: { initialText: string }) => {}) }));
vi.mock("../bridge", () => ({ bridge: () => ({ createWorkspaceFile: files.create }) }));
vi.mock("./CanvasRoom", () => ({ appendDrawingDraft: () => true }));

const engine = vi.hoisted(() => ({
  doc: null as unknown,
  readAsset: vi.fn(),
  refusal: null as string | null,
  opening: false,
}));
vi.mock("../collab/useEngineDoc", () => ({
  useEngineDoc: (args: { enabled: boolean }) => ({
    doc: args.enabled && !engine.refusal && !engine.opening ? engine.doc : null,
    available: args.enabled && !engine.refusal && !engine.opening,
    opening: args.enabled && engine.opening,
    engineMayEdit: !engine.refusal && !engine.opening,
    readOnlyReason: engine.refusal && "engine-refused-open",
    openRefusal: engine.refusal ?? undefined,
    changedOutside: false,
    saveError: null,
    saveState: {},
    deletedWhileEditing: false,
    readArtifactAsset: engine.readAsset,
    addImage: async () => ({ status: "unavailable" }),
    flushPendingLocalUpdates: async () => {},
  }),
}));

const folder = "Fair";
const ctx = {
  folder,
  workspaceId: "workspace",
  versionEpoch: 0,
  channel: { id: "channel" },
  report: vi.fn(),
  notice: vi.fn(),
  refresh: vi.fn(),
} as unknown as CanvasContext;
const stock: Placement = {
  id: "stock",
  source: { kind: "app", path: "inventory" },
  z: 1,
  bounds: { x: 10, y: 20, width: 300, height: 200 },
};
const orders: Placement = { ...stock, id: "orders", bounds: { ...stock.bounds, x: 500 } };
const camera: CameraLink = {
  get: () => ({ x: 0, y: 0, zoom: 1 }),
  subscribe: () => () => {},
  follow: () => {},
};

let arrow: ElementSnapshot;
let box: ElementSnapshot;
const ink = () => liveInk(engine.doc as Y.Doc, folder);

beforeEach(() => {
  engine.doc = new Y.Doc();
  // An arrow from the right edge of Stock to the left edge of Orders, and a mark on its own.
  arrow = new ArrowEnds().attach(arrowMark([308, 120], [504, 40]), [stock, orders], folder, 10);
  box = mark("rectangle", { x: 0, y: 600 });
  ink().write([arrow, box]);
  drawing.picture.mockReset();
  drawing.picture.mockImplementation(async (elements) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.dataset.ids = elements.map((e) => e.id).join(" ");
    return svg;
  });
  drawing.image.mockClear();
  engine.readAsset.mockReset();
  engine.refusal = null;
  engine.opening = false;
  files.create.mockReset();
  files.create.mockResolvedValue(undefined);
  editor.flush.mockClear();
  editor.selected = { ids: new Set() };
  vi.mocked(ctx.report).mockClear();
  vi.mocked(ctx.notice).mockClear();
});

afterEach(() => {
  cleanup();
  (engine.doc as Y.Doc | null)?.destroy();
  engine.doc = null;
});

function Stage(props: {
  placements: readonly Placement[];
  plane?: string;
  active?: boolean;
  canAsk?: boolean;
  exists?: boolean;
  close?: () => void;
  onUnsaved?: (unsaved: boolean) => void;
  cards?: Layout["cards"];
}) {
  return (
    <div className="cv-stage" tabIndex={-1}>
      <div className="cv-plane" style={{ transform: props.plane }} />
      <CanvasInk
        ctx={ctx}
        active={props.active ?? false}
        exists={props.exists ?? true}
        canAsk={props.canAsk ?? false}
        onReady={() => {}}
        close={props.close ?? (() => {})}
        onUnsaved={props.onUnsaved ?? (() => {})}
        cards={props.cards ?? []}
        boundsRef={{ current: undefined as Bounds | undefined }}
        camera={camera}
        placements={props.placements}
      />
    </div>
  );
}

const pictures = (kind = "marks") => [
  ...document.querySelectorAll<SVGSVGElement>(`.cv-ink-${kind} > svg`),
];
const shown = (kind?: string) => pictures(kind).map((svg) => svg.dataset.ids);
// What the picture was last asked to draw for one element.
const drawn = (id: string) =>
  drawing.picture.mock.calls
    .flatMap(([elements]) => elements as ElementSnapshot[])
    .findLast((e) => e.id === id)!;

it("starts aligned with widgets when ink mounts after the canvas has moved", () => {
  render(<Stage placements={[stock, orders]} plane="translate(120px, -40px) scale(0.75)" />);
  expect(document.querySelector<HTMLElement>(".cv-ink-world")!.style.transform).toBe(
    "translate(120px, -40px) scale(0.75)",
  );
});

it("keeps the drawing when the canvas re-renders with the same widget frames", async () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
  const before = pictures();
  const calls = drawing.picture.mock.calls.length;
  // A new list with new objects, and a raised z, as the Desk rebuilds it.
  rerender(<Stage placements={[{ ...stock, z: 4 }, { ...orders }]} />);
  rerender(<Stage placements={[{ ...stock }, { ...orders, source: { ...orders.source! } }]} />);
  await act(async () => {});
  expect(drawing.picture).toHaveBeenCalledTimes(calls);
  expect(pictures()).toEqual(before);
});

it("redraws only the arrow when its widget moves, and dashes it once the widget is gone", async () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
  const [, still] = pictures();
  expect(drawn(arrow.id).strokeStyle).toBe("solid");
  drawing.picture.mockClear();

  rerender(<Stage placements={[{ ...stock, bounds: { ...stock.bounds, y: 60 } }, orders]} />);
  await waitFor(() => expect(drawn(arrow.id)?.y).toBe(160));
  await waitFor(() => expect(pictures()[1]).toBe(still));
  expect(drawing.picture).toHaveBeenCalledOnce();

  rerender(<Stage placements={[orders]} />);
  await waitFor(() => expect(drawn(arrow.id).strokeStyle).toBe("dashed"));
  // The saved arrow keeps its own style and place.
  expect(ink().element(arrow.id)).toMatchObject({ strokeStyle: "solid", y: arrow.y });
});

it("shows a change made elsewhere, and the newest one when several arrive while it draws", async () => {
  render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
  const { promise, resolve } = Promise.withResolvers<void>();
  const plain = drawing.picture.getMockImplementation()!;
  drawing.picture.mockImplementationOnce(async (...args) => {
    await promise;
    return plain(...args);
  });
  const first = edit(box, { x: 10 });
  act(() => ink().write([first]));
  act(() => ink().write([edit(first, { x: 20 })]));
  resolve();
  await waitFor(() => expect(drawn(box.id).x).toBe(20));
  expect(shown()).toEqual([arrow.id, box.id]);
});

it("reports nothing on screen but keeps the last picture when a mark can't be drawn", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
  drawing.picture.mockRejectedValueOnce(Error("no fonts"));
  const next = edit(box, { x: 10 });
  act(() => ink().write([next]));
  await waitFor(() => expect(log).toHaveBeenCalled());
  expect(shown()).toEqual([arrow.id, box.id]);
  // The next change draws again.
  act(() => ink().write([edit(next, { x: 30 })]));
  await waitFor(() => expect(drawn(box.id).x).toBe(30));
  log.mockRestore();
});

it("holds the editor's drawing on screen until the picture has caught up", async () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toHaveLength(2));
  const surface = screen.getByRole("img", { name: "Canvas drawing" });
  expect(document.querySelector(".cv-draw")).toBeNull();

  rerender(<Stage placements={[stock, orders]} active />);
  await waitFor(() => expect(surface.hasAttribute("data-editing")).toBe(true));
  const calls = drawing.picture.mock.calls.length;
  act(() => ink().write([mark("ellipse")]));
  await act(async () => {});
  expect(drawing.picture).toHaveBeenCalledTimes(calls);

  const plain = drawing.picture.getMockImplementation()!;
  const { promise, resolve } = Promise.withResolvers<void>();
  drawing.picture.mockImplementation(async (...args) => {
    await promise;
    return plain(...args);
  });
  rerender(<Stage placements={[stock, orders]} />);
  await act(async () => {});
  expect(editor.flush).toHaveBeenCalled();
  expect(surface.hasAttribute("data-editing")).toBe(true);
  resolve();
  await waitFor(() => expect(surface.hasAttribute("data-editing")).toBe(false));
  expect(surface.dataset.marks).toBe("3");
  // The editor stays, so undo survives leaving Draw.
  expect(document.querySelector(".cv-draw")).not.toBeNull();
});

it("makes the drawing's file from the first mark", async () => {
  engine.doc = new Y.Doc();
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  expect(files.create).not.toHaveBeenCalled();
  const first = mark("freedraw", {
    points: [
      [0, 0],
      [9, 9],
    ],
    pressures: [],
    simulatePressure: true,
  });
  const { onFirst } = editor.props as DrawingEditorProps;
  await act(async () => expect(await onFirst([first], true)).toBe(true));
  expect(files.create).toHaveBeenCalledOnce();
  expect(files.create.mock.lastCall![0]).toMatchObject({ exclusive: true });
  const saved = JSON.parse(files.create.mock.lastCall![0].initialText);
  expect(saved.elements.map((e: ElementSnapshot) => e.id)).toEqual([first.id]);
});

it("shows an agent's suggestion apart from the drawing until someone keeps it", async () => {
  render(<Stage placements={[stock, orders]} />);
  await waitFor(() => expect(shown()).toHaveLength(2));
  const plan = planDrawingEdit(
    engine.doc as Y.Doc,
    { add: [{ type: "text", x: 80, y: 60, text: "By ferry?" }] },
    Date.now(),
    { folder, suggestion: "reply" },
  );
  if (!("update" in plan) || !plan.update) throw Error("No suggestion");
  const { update } = plan;
  act(() => Y.applyUpdate(engine.doc as Y.Doc, update));
  await waitFor(() => expect(shown("suggestions")).toHaveLength(1));
  const [id] = shown("suggestions");
  expect(shown().join(" ")).not.toContain(id);
  expect(drawn(id!)).toMatchObject({ strokeStyle: "dashed", opacity: 75 });

  fireEvent.click(screen.getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(shown("suggestions")).toEqual([]));
  await waitFor(() => expect(shown().join(" ")).toContain(id));
  expect(ctx.notice).toHaveBeenCalledWith("Kept the suggested marks.", expect.any(Function));
});

it("leaves Draw on Escape from the drawing's buttons, but not from a text field", async () => {
  const close = vi.fn();
  render(<Stage placements={[stock, orders]} active canAsk close={close} />);
  const done = await screen.findByRole("button", { name: "Done drawing" });
  const field = document.createElement("input");
  done.closest(".cv-stage")!.append(field);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(done, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("draws an image once its file loads, and tries again when it can't", async () => {
  const asset = {
    id: "stall",
    mimeType: "image/png",
    created: 1,
    ref: "assets/excalidraw/stall.png",
    sha256: "a".repeat(64),
  };
  const picture = mark("image", {
    x: 900,
    fileId: "stall",
    status: "saved",
    scale: [1, 1],
    crop: null,
  });
  ink().addAsset(asset);
  ink().write([picture]);
  engine.readAsset.mockRejectedValueOnce(Error("no answer"));
  render(<Stage placements={[stock, orders]} />);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("An image couldn’t load."),
  );
  expect(shown()).toEqual([arrow.id, `${box.id} ${picture.id}`]);

  const [still] = pictures();
  engine.readAsset.mockResolvedValue({ descriptor: asset, bytes: new Uint8Array([1, 2, 3]) });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(drawing.picture.mock.lastCall![2].stall?.dataURL).toBe("data:image/png;base64,AQID"),
  );
  expect(screen.queryByRole("status")).toBeNull();
  // The arrow holds no image, so it isn't drawn again.
  await waitFor(() => expect(pictures()).toHaveLength(2));
  expect(pictures()[0]).toBe(still);
});

// Two marks far apart with a widget in the gap between them. A box around all
// the marks would cover the gap widget; each mark on its own touches nothing.
const gap: Placement = { ...stock, id: "gap", bounds: { x: 400, y: 600, width: 100, height: 50 } };
const widgets = [stock, orders, gap];
const cards = widgets.map((p) => ({
  id: p.id,
  z: p.z,
  bounds: p.bounds,
  reference: p.id[0]!.repeat(43),
})) as unknown as Layout["cards"];
const sent = () => {
  const [marks, , nearby] = drawing.image.mock.lastCall! as [
    ElementSnapshot[],
    Bounds[],
    { id: string }[],
  ];
  return { marks: marks.map((m) => m.id), nearby: nearby.map((c) => c.id) };
};

it("asks in Room with every mark and the widgets each mark touches", async () => {
  const far = mark("rectangle", { x: 1000, y: 600 });
  ink().write([far]);
  render(<Stage placements={widgets} cards={cards} active canAsk />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  await waitFor(() => expect(files.create).toHaveBeenCalledOnce());
  // Marks still in the editor are saved first.
  expect(editor.flush).toHaveBeenCalled();
  expect(sent()).toEqual({ marks: [arrow.id, box.id, far.id], nearby: ["stock", "orders"] });
  const details = JSON.parse(files.create.mock.lastCall![0].initialText);
  expect(details.selection[0]).toMatchObject({ type: "arrow", from: "stock", to: "orders" });
});

it("asks in Room with only the selected marks and the labels inside them", async () => {
  const label = mark("text", {
    containerId: box.id,
    text: "Hi",
    originalText: "Hi",
    fontSize: 20,
    fontFamily: 5,
    textAlign: "center",
    verticalAlign: "middle",
    lineHeight: 1.25,
    autoResize: true,
  });
  ink().write([label]);
  editor.selected = { ids: new Set([box.id]) };
  render(<Stage placements={widgets} cards={cards} active canAsk />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  await waitFor(() => expect(drawing.image).toHaveBeenCalledOnce());
  expect(sent()).toEqual({ marks: [box.id, label.id], nearby: [] });
});

it("asks in Room with the widgets inside the box someone drew around their marks", async () => {
  const { x, y, width, height } = stock.bounds;
  editor.selected = {
    ids: new Set([box.id]),
    box: { x: x + width - 5, y, width: 10, height },
  };
  render(<Stage placements={widgets} cards={cards} active canAsk />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  await waitFor(() => expect(drawing.image).toHaveBeenCalledOnce());
  expect(sent()).toEqual({ marks: [box.id], nearby: ["stock"] });
});

it("keeps every mark on screen when one is brought to the front", async () => {
  render(<Stage placements={widgets} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
  act(() => ink().write([edit(arrow, { index: "b01" })]));
  await waitFor(() => expect(shown()).toEqual([box.id, arrow.id]));
});

it("makes one file for images added together", async () => {
  engine.doc = new Y.Doc();
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  const { onFirst } = editor.props as DrawingEditorProps;
  await act(async () =>
    expect(await Promise.all([onFirst([], true), onFirst([], true)])).toEqual([true, true]),
  );
  expect(files.create).toHaveBeenCalledOnce();
  expect(ctx.report).not.toHaveBeenCalled();
});

it("says why the first drawing can't open, and offers to try again", async () => {
  engine.refusal = "Another device is saving this file.";
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  expect(screen.getByRole("status").textContent).toBe(engine.refusal);
  expect((editor.props as DrawingEditorProps).writable).toBe(false);
  engine.refusal = null;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((editor.props as DrawingEditorProps).writable).toBe(true);
});

it("reports first marks as unsaved until their file opens", async () => {
  engine.refusal = "Not yet.";
  const onUnsaved = vi.fn();
  render(<Stage placements={[]} exists={false} active onUnsaved={onUnsaved} />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  expect(onUnsaved).toHaveBeenLastCalledWith(true);
  engine.refusal = null;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(onUnsaved).toHaveBeenLastCalledWith(false);
});

it("forgets a first mark that was undone before it could be saved", async () => {
  files.create.mockRejectedValueOnce(Error("The disk is full."));
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  const { onFirst } = editor.props as DrawingEditorProps;
  await act(async () => expect(await onFirst([box], true)).toBe(false));
  expect(screen.getByRole("status").textContent).toBe("The first mark isn’t saved yet.");
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([], false)));
  expect(screen.queryByRole("status")).toBeNull();
  expect(files.create).toHaveBeenCalledOnce();
});

it("sends nothing to Room while a selected image is still being saved", async () => {
  editor.selected = { ids: new Set([box.id, "pasted"]) };
  render(<Stage placements={widgets} cards={cards} active canAsk />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  expect(ctx.report).toHaveBeenCalledWith(
    "An image you selected is still being saved. Try again in a moment.",
  );
  expect(files.create).not.toHaveBeenCalled();
});

it("sends all of a turned image to Room", async () => {
  const image = mark("image", { width: 200, height: 40, angle: Math.PI / 2, fileId: "leaf" });
  ink().write([image]);
  editor.selected = { ids: new Set([image.id]) };
  render(<Stage placements={[]} active canAsk />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
  await waitFor(() => expect(drawing.image).toHaveBeenCalledOnce());
  const [sentBox] = drawing.image.mock.lastCall![1] as Bounds[];
  expect(sentBox!.width).toBeCloseTo(40);
  expect(sentBox!.height).toBeCloseTo(200);
});

it("leaves web frames out of the picture, as the editor does", async () => {
  ink().write([mark("iframe")]);
  render(<Stage placements={widgets} />);
  await waitFor(() => expect(shown()).toEqual([arrow.id, box.id]));
});

it("stays unsaved until every image is stored, though the file is open", async () => {
  const onUnsaved = vi.fn();
  render(<Stage placements={[]} active onUnsaved={onUnsaved} />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  act(() => (editor.props as DrawingEditorProps).onStoring(true));
  expect(onUnsaved).toHaveBeenLastCalledWith(true);
  act(() => (editor.props as DrawingEditorProps).onStoring(false));
  expect(onUnsaved).toHaveBeenLastCalledWith(false);
});

it("takes no marks while a drawing made here opens again", async () => {
  engine.doc = new Y.Doc();
  const stage = <Stage placements={[]} exists={false} active />;
  const { rerender } = render(stage);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  expect((editor.props as DrawingEditorProps).writable).toBe(true);
  engine.opening = true;
  rerender(<Stage placements={[stock]} exists active />);
  expect((editor.props as DrawingEditorProps).writable).toBe(false);
  expect(screen.getByRole("status").textContent).toBe("Opening drawing…");
});

it("makes one file when someone tries again and leaves Draw at once", async () => {
  files.create.mockRejectedValueOnce(Error("The disk is full."));
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  files.create.mockClear();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await (editor.props as DrawingEditorProps).onFirst([box], true);
  });
  expect(files.create).toHaveBeenCalledOnce();
});

it("holds an exit while the first drawing can't be saved, and lets it go once it can", async () => {
  files.create.mockRejectedValue(Error("The disk is full."));
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  expect(hasPendingEditorDrafts()).toBe(false);
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  expect(hasPendingEditorDrafts()).toBe(true);
  files.create.mockClear();
  await act(async () => expect(await settlePendingEditorDrafts()).toBe(false));
  // One more try, not a loop.
  expect(files.create).toHaveBeenCalledOnce();
  expect(hasPendingEditorDrafts()).toBe(true);
  files.create.mockResolvedValue(undefined);
  const settling = settlePendingEditorDrafts();
  await act(async () => {});
  expect(await settling).toBe(true);
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("holds an exit until the first drawing's file is made and open", async () => {
  engine.opening = true;
  const made = Promise.withResolvers<void>();
  files.create.mockReturnValueOnce(made.promise);
  const { rerender } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (editor.props as DrawingEditorProps).onFirst([box], true));
  let settled: boolean | undefined;
  const settling = settlePendingEditorDrafts().then((result) => (settled = result));
  await act(async () => made.resolve());
  expect(settled).toBeUndefined();
  engine.opening = false;
  rerender(<Stage placements={[stock]} exists={false} active />);
  await act(async () => void (await settling));
  expect(settled).toBe(true);
  expect(files.create).toHaveBeenCalledOnce();
});

it("holds an exit when the first drawing's file can't open", async () => {
  engine.refusal = "Another device is saving this file.";
  render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  await act(async () => expect(await settlePendingEditorDrafts()).toBe(false));
  engine.refusal = null;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("still holds an exit for a first drawing whose canvas closed before it was saved", async () => {
  files.create.mockRejectedValue(Error("The disk is full."));
  const { unmount } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  await act(async () => unmount());
  expect(hasPendingEditorDrafts()).toBe(true);
  expect(await settlePendingEditorDrafts()).toBe(false);
  files.create.mockResolvedValue(undefined);
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(files.create.mock.lastCall![0].initialText).toContain(box.id);
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("lets an exit go once a closed canvas's first drawing has its file, though it couldn't open", async () => {
  engine.refusal = "Another device is saving this file.";
  const { unmount } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  expect(hasPendingEditorDrafts()).toBe(true);
  await act(async () => unmount());
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(files.create).toHaveBeenCalledOnce();
});

it("lets an exit go once a closed canvas has another drawing", async () => {
  files.create.mockRejectedValue(Error("The disk is full."));
  const { unmount } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  await act(async () => unmount());
  expect(hasPendingEditorDrafts()).toBe(true);
  vi.mocked(ctx.report).mockClear();
  files.create.mockRejectedValue(
    Object.assign(Error("EEXIST: file already exists"), { code: "EEXIST" }),
  );
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(ctx.report).toHaveBeenCalledOnce();
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("says so when a canvas closes while another drawing takes its place", async () => {
  const made = Promise.withResolvers<void>();
  files.create.mockReturnValueOnce(made.promise);
  const { unmount } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (editor.props as DrawingEditorProps).onFirst([box], true));
  await act(async () => unmount());
  await act(async () =>
    made.reject(Object.assign(Error("EEXIST: file already exists"), { code: "EEXIST" })),
  );
  expect(ctx.report).toHaveBeenCalledOnce();
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("doesn't bring back a deleted drawing whose first save had failed", async () => {
  files.create.mockRejectedValueOnce(Error("The disk is full."));
  const { rerender, unmount } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  rerender(<Stage placements={[stock]} exists active />);
  expect((editor.props as DrawingEditorProps).session).not.toBeNull();
  rerender(<Stage placements={[stock]} exists={false} active />);
  expect(hasPendingEditorDrafts()).toBe(false);
  await act(async () => unmount());
  expect(files.create).toHaveBeenCalledOnce();
});

it("holds an exit when a file found for the first marks can't open", async () => {
  files.create.mockRejectedValue(Error("The disk is full."));
  const { rerender } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  engine.refusal = "Another device is saving this file.";
  rerender(<Stage placements={[stock]} exists active />);
  await act(async () => expect(await settlePendingEditorDrafts()).toBe(false));
  engine.refusal = null;
  rerender(<Stage placements={[]} exists active />);
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("starts a new drawing after the one made here is deleted outside dohc", async () => {
  const { rerender } = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([box], true)));
  // The list of files hears of the new drawing late.
  rerender(<Stage placements={[stock]} exists={false} active />);
  expect(files.create).toHaveBeenCalledOnce();
  rerender(<Stage placements={[stock]} exists active />);
  const { mounted } = editor;
  rerender(<Stage placements={[stock]} exists={false} active />);
  // An empty editor, which stays for every mark made before the new file opens.
  expect(editor.mounted).toBe(mounted + 1);
  expect((editor.props as DrawingEditorProps).session).toBeNull();
  expect((editor.props as DrawingEditorProps).writable).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => void (await (editor.props as DrawingEditorProps).onFirst([arrow], true)));
  expect(files.create).toHaveBeenCalledTimes(2);
  expect((editor.props as DrawingEditorProps).session).not.toBeNull();
  expect(editor.mounted).toBe(mounted + 1);
});
