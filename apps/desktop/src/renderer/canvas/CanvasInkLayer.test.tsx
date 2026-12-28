// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useImperativeHandle, useLayoutEffect } from "react";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { planDrawingEdit } from "@dohc/excalidraw-scene/agent";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "../pendingEditorDrafts";
import { CanvasInk } from "./CanvasInkLayer";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { inkPath } from "../../canvasFolder";
import { liveInk, revise } from "./canvasInk";
import { ArrowEnds } from "./drawingScene";
import { arrowMark, mark } from "./drawingScene.fixture";
import type { DrawingEditorHandle, DrawingEditorProps } from "./DrawingEditor";
import type { Layout } from "../../canvasLayout";
import { canvasContext } from "./canvasContext.testSupport";
import type { Bounds, CameraLink, CanvasContext, Placement } from "./types";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

const drawing = vi.hoisted(() => ({
  paths: ["Fair/Selection.png"],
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
    // DrawingEditor delivers the remaining stroke in its layout cleanup.
    useLayoutEffect(
      () => () => {
        editor.flush();
      },
      [],
    );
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
  addChatFiles: async () => ({ paths: drawing.paths }),
}));
const files = vi.hoisted(() => ({ create: vi.fn(async (_: { initialText: string }) => {}) }));
const saveWaiting = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../collab/engineDocLease", () => ({ saveWaitingEngineDocs: saveWaiting }));
vi.mock("../bridge", () => ({ bridge: () => ({ createWorkspaceFile: files.create }) }));
vi.mock("./CanvasRoom", () => ({ appendDrawingDraft: () => true }));

const engine = vi.hoisted(() => ({
  doc: null as unknown,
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
    readArtifactAsset: vi.fn().mockRejectedValue(new Error("Missing image")),
    addImage: async () => ({ status: "unavailable" }),
    flushPendingLocalUpdates: async () => {},
  }),
}));

const folder = "Fair";
const ctx = canvasContext({
  folder,
  workspaceId: "workspace",
  versionEpoch: 0,
  channel: { id: "channel" } as CanvasContext["channel"],
});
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
  folder?: string;
  placements: readonly Placement[];
  boundsRef?: { current: Bounds | undefined };
  active?: boolean;
  canAsk?: boolean;
  exists?: boolean;
  onUnsaved?: (unsaved: boolean) => void;
  cards?: Layout["cards"];
}) {
  return (
    <div className="cv-stage" tabIndex={-1}>
      <div className="cv-plane" />
      <CanvasInk
        ctx={props.folder ? { ...ctx, folder: props.folder } : ctx}
        active={props.active ?? false}
        exists={props.exists ?? true}
        canAsk={props.canAsk ?? false}
        onReady={() => {}}
        close={() => {}}
        onUnsaved={props.onUnsaved ?? (() => {})}
        cards={props.cards ?? []}
        boundsRef={props.boundsRef ?? { current: undefined }}
        camera={camera}
        placements={props.placements}
      />
    </div>
  );
}

const shown = (kind = "marks") =>
  [...document.querySelectorAll<SVGSVGElement>(`.cv-ink-${kind} > svg`)].map(
    (svg) => svg.dataset.ids,
  );
// What the picture was last asked to draw for one element.
const drawn = (id: string) =>
  drawing.picture.mock.calls
    .flatMap(([elements]) => elements as ElementSnapshot[])
    .findLast((e) => e.id === id)!;

it("clears a missing image warning only when the last copy leaves the drawing", async () => {
  const scene = ink();
  const asset = {
    id: "picture",
    mimeType: "image/png",
    created: 1,
    ref: "assets/picture.png",
    sha256: "a".repeat(64),
  };
  scene.addAsset(asset);
  const first = mark("image", { fileId: asset.id, status: "saved" });
  const second = mark("image", { fileId: asset.id, status: "saved", x: 80 });
  scene.write([first, second]);
  render(<Stage placements={[]} active canAsk />);
  const message = "An image couldn’t load.";
  await screen.findByText(message);
  const ask = screen.getByRole("button", { name: "Ask in Room" });
  expect(ask).toHaveProperty("disabled", true);
  act(() => {
    ink().write([revise({ ...first, isDeleted: true })]);
  });
  expect(screen.getByText(message)).toBeTruthy();
  const removed = revise({ ...second, isDeleted: true });
  act(() => {
    ink().write([removed]);
  });
  expect(screen.queryByText(message)).toBeNull();
  expect(ask).toHaveProperty("disabled", false);
  act(() => {
    ink().write([revise(second, removed)]);
  });
  await screen.findByText(message);
  expect(ask).toHaveProperty("disabled", true);
});

it("saves the departing canvas after flushing Draw even when both canvases stay mounted", async () => {
  const canvases = (first: boolean) => (
    <>
      <Stage placements={[]} active={first} />
      <Stage folder="canvas-other" placements={[]} active={!first} />
    </>
  );
  const { mounted } = editor;
  const view = render(canvases(true));
  await waitFor(() => expect(editor.mounted).toBeGreaterThan(mounted));
  saveWaiting.mockClear();
  view.rerender(canvases(false));
  await waitFor(() =>
    expect(saveWaiting).toHaveBeenCalledExactlyOnceWith("workspace", [inkPath(folder)]),
  );
  expect(editor.flush).toHaveBeenCalledBefore(saveWaiting);
});

it("saves after the editor delivers its last stroke when settling directly from Draw", async () => {
  const view = render(<Stage placements={[]} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  saveWaiting.mockClear();
  editor.flush.mockClear();
  view.unmount();
  expect(saveWaiting).toHaveBeenCalledExactlyOnceWith("workspace", [inkPath(folder)]);
  expect(editor.flush).toHaveBeenCalledBefore(saveWaiting);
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

it.each(["switch", "settle"])(
  "shows a suggestion separately until kept and saves it on %s",
  async (departure) => {
    const canvas = (visible: boolean) => (
      <CanvasVisible.Provider value={visible}>
        <Stage placements={[stock, orders]} />
      </CanvasVisible.Provider>
    );
    const view = render(canvas(true));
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
    saveWaiting.mockClear();
    // The document stays open as it would in another widget.
    if (departure === "switch") view.rerender(canvas(false));
    view.unmount();
    expect(
      ink()
        .current()
        .some((element) => element.id === id),
    ).toBe(true);
    expect(saveWaiting).toHaveBeenCalledExactlyOnceWith("workspace", [inkPath(folder)]);
  },
);

// Two marks far apart with a widget in the gap between them. A box around all
// the marks would cover the gap widget; each mark on its own touches nothing.
const gap: Placement = { ...stock, id: "gap", bounds: { x: 400, y: 600, width: 100, height: 50 } };
const widgets = [stock, orders, gap];

it("keeps unrelated drags out of the drawing until a mark attaches to the widget", async () => {
  const boundsRef = { current: undefined as Bounds | undefined };
  const stage = (placements: readonly Placement[], here = folder) => (
    <Stage folder={here} placements={placements} boundsRef={boundsRef} />
  );
  const { rerender } = render(stage(widgets));
  const initial = boundsRef.current;
  expect(initial).toBeDefined();
  const moved = { ...gap, bounds: { ...gap.bounds, x: 900 } };
  const next = [stock, orders, moved];
  rerender(stage(next));
  expect(boundsRef.current).toBe(initial);

  const attached = new ArrowEnds().attach(arrowMark([400, 625], [600, 625]), [gap], folder, 10);
  act(() => ink().write([attached]));
  await waitFor(() => expect(drawn(attached.id)?.x).toBe(900));
  expect(boundsRef.current!.width).toBeGreaterThan(initial!.width);
  rerender(stage([stock, orders]));
  await waitFor(() => expect(drawn(attached.id)).toMatchObject({ x: 400, strokeStyle: "dashed" }));
  rerender(stage(next));
  await waitFor(() => expect(drawn(attached.id)).toMatchObject({ x: 900, strokeStyle: "solid" }));
  rerender(stage(next, "Other"));
  await waitFor(() => expect(drawn(attached.id)).toMatchObject({ x: 400, strokeStyle: "solid" }));
});

it("keeps every widget available for snapping in Draw, including unbound ones", async () => {
  const { rerender } = render(<Stage placements={widgets} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  const moved = { ...gap, bounds: { ...gap.bounds, x: 900 } };
  rerender(<Stage placements={[moved, stock, orders]} active />);
  expect((editor.props as DrawingEditorProps).placements).toEqual([moved, stock, orders]);
});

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
  // A picture not saved yet can't be asked about.
  const ask = await screen.findByRole("button", { name: "Ask in Room" });
  await waitFor(() => expect(ask).toHaveProperty("disabled", false));
  editor.selected = { ids: new Set(["saving"]) };
  const shaken = recordShakes();
  fireEvent.click(ask);
  await waitFor(() => expect(shaken).toEqual([document.querySelector(".cv-ink-tools")]));
  // Nor one too large to attach.
  editor.selected = { ids: new Set([box.id]) };
  drawing.paths = [];
  const again = recordShakes();
  fireEvent.click(ask);
  await waitFor(() => expect(again).toEqual([document.querySelector(".cv-ink-tools")]));
  drawing.paths = ["Fair/Selection.png"];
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

it("saves marks made during creation when Draw has already closed", async () => {
  const made = Promise.withResolvers<void>();
  files.create.mockReturnValueOnce(made.promise);
  const view = render(<Stage placements={[]} exists={false} active />);
  await waitFor(() => expect(document.querySelector(".cv-draw")).not.toBeNull());
  await act(async () => void (editor.props as DrawingEditorProps).onFirst([box], true));
  await act(async () => void (editor.props as DrawingEditorProps).onFirst([box, arrow], true));
  view.rerender(<Stage placements={[]} exists={false} />);
  saveWaiting.mockClear();
  await act(async () => made.resolve());
  expect((editor.props as DrawingEditorProps).session).not.toBeNull();
  expect(saveWaiting).toHaveBeenCalledExactlyOnceWith("workspace", [inkPath(folder)]);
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
