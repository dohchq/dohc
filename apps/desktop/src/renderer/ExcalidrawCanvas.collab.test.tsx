// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { declareSceneRoots, foldScene, insertElementRevision } from "@dohc/excalidraw-scene";
import * as Y from "yjs";
import type { PresenceTransport } from "./collab/presenceChannel";

const excalidraw = vi.hoisted(() => {
  let rendering = false;
  const view = { elements: [] as unknown[], newElement: null as unknown };
  const updateScene = vi.fn((scene: { elements?: readonly unknown[] }) => {
    if (rendering) {
      throw new Error("The Excalidraw API was used during child render.");
    }
    if (scene.elements) view.elements = [...scene.elements];
  });
  const api = {
    updateScene,
    addFiles: vi.fn(),
    getSceneElements: () => view.elements,
    getSceneElementsIncludingDeleted: () => view.elements,
    getAppState: () => ({
      isLoading: false,
      width: 800,
      height: 600,
      newElement: view.newElement,
    }),
    onChange: () => () => {},
    setViewport: vi.fn(),
  };
  return {
    updateScene,
    view,
    props: null as null | Record<string, unknown>,
    beginRender: () => {
      rendering = true;
    },
    endRender: () => {
      rendering = false;
    },
    receiveApiCallback: (callback: ((api: unknown) => void) | undefined) => callback?.(api),
  };
});

vi.mock("@excalidraw/excalidraw", () => {
  const MainMenu = Object.assign(() => null, {
    DefaultItems: {
      ClearCanvas: () => null,
      SaveAsImage: () => null,
      ChangeCanvasBackground: () => null,
      Help: () => null,
    },
  });
  return {
    CaptureUpdateAction: { NEVER: "never" },
    MainMenu,
    getNonDeletedElements: (elements: readonly unknown[]) => elements,
    Excalidraw: (props: Record<string, unknown>) => {
      excalidraw.props = props;
      excalidraw.beginRender();
      try {
        excalidraw.receiveApiCallback(
          props.onExcalidrawAPI as ((api: unknown) => void) | undefined,
        );
      } finally {
        excalidraw.endRender();
      }
      return null;
    },
    isInvisiblySmallElement: () => false,
    restoreAppState: vi.fn(),
    // Like Excalidraw, drops a connection to an element the scene doesn't have.
    restoreElements: vi.fn(
      (elements: readonly { id: string; boundElements?: { id: string }[] | null }[]) =>
        elements.map((e) => ({
          ...e,
          restored: true,
          boundElements: e.boundElements?.filter(({ id }) => elements.some((o) => o.id === id)),
        })),
    ),
    serializeAsJSON: vi.fn(),
  };
});

import ExcalidrawCanvas from "./ExcalidrawCanvas";
import { EMPTY_EXCALIDRAW_DOCUMENT, parseExcalidrawDocument } from "./excalidrawDocument";
import { hasPendingYDocDeliveries, settleYDocDeliveries } from "./pendingYDocDeliveries";
import { CanvasVisible } from "./ui/CanvasTopLayer";

const saveWaiting = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./collab/engineDocLease", () => ({ saveWaitingEngineDocs: saveWaiting }));

const animationFrames = new Map<number, FrameRequestCallback>();
let nextAnimationFrame = 1;

function flushAnimationFrame(): void {
  const callbacks = [...animationFrames.values()];
  animationFrames.clear();
  act(() => {
    for (const callback of callbacks) callback(performance.now());
  });
}

function rectangle(version: number, nonce: number, x: number) {
  return {
    id: "shape",
    type: "rectangle",
    version,
    versionNonce: nonce,
    isDeleted: false,
    index: "a0",
    x,
  };
}

function trackedPresenceTransport() {
  let pollCalls = 0;
  let leaveCalls = 0;
  const activePolls = new Set<AbortSignal>();
  const transport: PresenceTransport = {
    async publish() {
      return { version: 1, peers: [] };
    },
    async leave() {
      leaveCalls += 1;
    },
    poll: ({ signal }) => {
      pollCalls += 1;
      activePolls.add(signal);
      return new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            activePolls.delete(signal);
            resolve({ version: 1, peers: [] });
          },
          { once: true },
        );
      });
    },
  };
  return {
    transport,
    activePolls: () => activePolls.size,
    pollCalls: () => pollCalls,
    leaveCalls: () => leaveCalls,
  };
}

beforeEach(() => {
  animationFrames.clear();
  nextAnimationFrame = 1;
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      const frame = nextAnimationFrame;
      nextAnimationFrame += 1;
      animationFrames.set(frame, callback);
      return frame;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((frame: number) => {
      animationFrames.delete(frame);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  excalidraw.updateScene.mockReset();
  excalidraw.view.elements = [];
  excalidraw.view.newElement = null;
  excalidraw.props = null;
});

it("renders remote scene updates without echoing them", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
    />,
  );
  await waitFor(() => expect(excalidraw.updateScene).toHaveBeenCalled());
  excalidraw.updateScene.mockClear();

  act(() => insertElementRevision(doc, rectangle(1, 10, 20)));
  expect(excalidraw.updateScene).toHaveBeenCalledWith(
    expect.objectContaining({
      elements: [expect.objectContaining({ id: "shape", x: 20 })],
      captureUpdate: "never",
    }),
  );
  const beforeEcho = Y.encodeStateVector(doc);
  act(() => {
    (
      excalidraw.props?.onChange as (
        elements: readonly unknown[],
        appState: Record<string, unknown>,
        files: Record<string, unknown>,
      ) => void
    )([rectangle(1, 10, 20)], {}, {});
  });
  flushAnimationFrame();
  expect(Y.encodeStateAsUpdate(doc, beforeEcho)).toHaveLength(2);
});

it("connects a label to its box when the label arrives after the box", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  const boundElements = [{ id: "label", type: "text" }];
  insertElementRevision(doc, { ...rectangle(1, 10, 20), boundElements });
  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
    />,
  );
  await waitFor(() => expect(excalidraw.updateScene).toHaveBeenCalled());
  act(() => insertElementRevision(doc, { ...rectangle(1, 11, 60), id: "label", index: "a1" }));

  const shown = (excalidraw.updateScene.mock.calls as unknown as [{ elements: object[] }][]).map(
    ([scene]) => scene.elements,
  );
  expect(shown[0]).toEqual([expect.objectContaining({ id: "shape", boundElements: [] })]);
  expect(shown.at(-1)).toEqual([
    expect.objectContaining({ id: "shape", version: 1, versionNonce: 10, boundElements }),
    expect.objectContaining({ id: "label", version: 1, versionNonce: 11, restored: true }),
  ]);
});

it("keeps an edit that is not saved yet when someone else's update arrives", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  insertElementRevision(doc, rectangle(1, 10, 20));
  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
    />,
  );
  await waitFor(() => expect(excalidraw.updateScene).toHaveBeenCalled());
  const shape = () => {
    const [scene] = excalidraw.updateScene.mock.lastCall as unknown as [
      { elements: { id: string }[] },
    ];
    return scene.elements.find(({ id }) => id === "shape");
  };

  excalidraw.view.elements = [rectangle(2, 11, 60)];
  act(() => insertElementRevision(doc, { ...rectangle(1, 12, 90), id: "theirs", index: "a1" }));
  expect(shape()).toMatchObject({ version: 2, versionNonce: 11, x: 60 });

  act(() => insertElementRevision(doc, rectangle(3, 13, 120)));
  expect(shape()).toMatchObject({ version: 3, versionNonce: 13, x: 120 });
});

it("blocks a stale canvas callback as soon as the scene becomes read-only", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  const presence = trackedPresenceTransport();
  const collaboration = {
    topic: "scene-1",
    clientId: "client-1",
    displayName: "Alice",
    transport: presence.transport,
  };
  const document = parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT);
  const view = render(
    <ExcalidrawCanvas
      document={document}
      readOnly={false}
      sceneDoc={doc}
      presence={collaboration}
    />,
  );
  await waitFor(() => expect(presence.activePolls()).toBe(1));
  const staleOnChange = excalidraw.props?.onChange as (
    elements: readonly unknown[],
    appState: Record<string, unknown>,
    files: Record<string, unknown>,
  ) => void;
  act(() => staleOnChange([rectangle(1, 10, 20)], {}, {}));
  expect(animationFrames.size).toBe(1);

  view.rerender(
    <ExcalidrawCanvas document={document} readOnly sceneDoc={doc} presence={collaboration} />,
  );

  expect(excalidraw.props?.viewModeEnabled).toBe(true);
  expect(excalidraw.props?.onChange).toBeUndefined();
  expect(animationFrames.size).toBe(0);
  // What was drawn while it could be edited is in the document, for the copy set aside. Nothing later is.
  expect(foldScene(doc).elements).toEqual([rectangle(1, 10, 20)]);
  const before = Y.encodeStateVector(doc);
  act(() => staleOnChange([rectangle(2, 11, 30)], {}, {}));
  flushAnimationFrame();
  expect(Y.encodeStateAsUpdate(doc, before)).toHaveLength(2);
  await waitFor(() => {
    expect(excalidraw.props?.isCollaborating).toBe(false);
    expect(presence.activePolls()).toBe(0);
  });
  expect(presence.leaveCalls()).toBe(1);
});

type Change = (
  elements: readonly unknown[],
  appState: Record<string, unknown>,
  files: Record<string, unknown>,
) => void;

const SKETCH = parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT);
const FILE = { workspaceId: "ws", path: "sketch.excalidraw" };

/** A canvas on its own document, with the clock and every write to the document in hand. */
async function drawingCanvas(visible?: boolean) {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  const canvas = <ExcalidrawCanvas document={SKETCH} readOnly={false} sceneDoc={doc} file={FILE} />;
  const view = render(
    visible === undefined ? (
      canvas
    ) : (
      <CanvasVisible.Provider value={visible}>{canvas}</CanvasVisible.Provider>
    ),
  );
  await waitFor(() => expect(excalidraw.updateScene).toHaveBeenCalled());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const writes: number[] = [];
  const began = Date.now();
  doc.on("update", () => writes.push(Date.now() - began));
  const stroke = (version: number) => ({ ...rectangle(version, version, version), id: "stroke" });
  return {
    doc,
    view,
    writes,
    stroke,
    /** One frame of the stroke, as Excalidraw reports it. */
    draw(version: number, cursorButton: "down" | "up" = "down") {
      excalidraw.view.elements = [stroke(version)];
      act(() =>
        (excalidraw.props?.onChange as Change)(excalidraw.view.elements, { cursorButton }, {}),
      );
      flushAnimationFrame();
    },
    drawn: () => foldScene(doc).elements.find(({ id }) => id === "stroke")?.version,
  };
}

it("saves the full stroke when switching away from a mounted sketch widget", async () => {
  const { doc, draw, drawn, view } = await drawingCanvas(true);
  draw(1);
  draw(2);
  expect(drawn()).toBe(1);
  saveWaiting.mockClear();
  view.rerender(
    <CanvasVisible.Provider value={false}>
      <ExcalidrawCanvas document={SKETCH} readOnly={false} sceneDoc={doc} file={FILE} />
    </CanvasVisible.Provider>,
  );
  expect(drawn()).toBe(2);
  expect(saveWaiting).toHaveBeenCalledExactlyOnceWith(FILE.workspaceId, [FILE.path]);
});

it("writes a stroke at once, then twice a second, and in full when it ends", async () => {
  const { draw, drawn, writes } = await drawingCanvas();
  for (let frame = 1; frame <= 300; frame += 1) {
    draw(frame);
    if (frame === 1) expect(drawn()).toBe(1);
    act(() => vi.advanceTimersByTime(1000 / 60));
  }
  // Excalidraw reports the button up before it adds the last point.
  draw(300, "up");
  draw(301, "up");
  expect(drawn()).toBe(301);
  expect(writes.length).toBeLessThanOrEqual(12);
  // Longer gaps would let the engine save the whole file while the stroke is still going.
  const gaps = writes.slice(1).map((at, index) => at - writes[index]!);
  expect(Math.max(...gaps)).toBeLessThan(600);
});

it("writes the rest of a stroke whose end is never reported", async () => {
  const { draw, drawn } = await drawingCanvas();
  draw(1);
  draw(2);
  expect(drawn()).toBe(1);
  act(() => vi.advanceTimersByTime(500));
  expect(drawn()).toBe(2);
});

it("keeps a stroke the document lacks and drops what someone else deleted", async () => {
  const { doc, draw, drawn, stroke } = await drawingCanvas();
  act(() => insertElementRevision(doc, rectangle(1, 10, 20)));
  const change = excalidraw.props?.onChange as Change;
  // The pen goes down with nothing drawn yet, so the stroke waits for the next write.
  act(() => change([rectangle(1, 10, 20)], { cursorButton: "down" }, {}));
  flushAnimationFrame();
  excalidraw.view.elements = [rectangle(1, 10, 20), stroke(5)];
  act(() => change(excalidraw.view.elements, { cursorButton: "down" }, {}));
  flushAnimationFrame();
  expect(drawn()).toBeUndefined();

  const shown = () =>
    (excalidraw.updateScene.mock.lastCall as unknown as [{ elements: unknown[] }])[0].elements;
  act(() => insertElementRevision(doc, { ...rectangle(2, 11, 20), isDeleted: true }));
  expect(shown()).toEqual([expect.objectContaining({ id: "shape", isDeleted: true }), stroke(5)]);
  // A shape can also leave the document without leaving a deleted element behind.
  const { revisions } = declareSceneRoots(doc);
  act(() => doc.transact(() => [...revisions.keys()].forEach((key) => revisions.delete(key))));
  expect(shown()).toEqual([stroke(5)]);
  draw(6, "up");
  expect(drawn()).toBe(6);
});

it("goes on with the same stroke when someone else's edit arrives just after a write", async () => {
  const { doc, drawn, stroke } = await drawingCanvas();
  // Excalidraw adds each point to the stroke it began with, wherever the canvas shows it.
  const live = stroke(1);
  excalidraw.view.newElement = live;
  excalidraw.view.elements = [live];
  const report = (cursorButton: "down" | "up") =>
    act(() =>
      (excalidraw.props?.onChange as Change)(excalidraw.view.elements, { cursorButton }, {}),
    );
  report("down");
  flushAnimationFrame();
  Object.assign(live, stroke(2));
  report("down");
  act(() => vi.advanceTimersByTime(500));
  expect(drawn()).toBe(2);
  act(() => insertElementRevision(doc, rectangle(1, 10, 20)));
  Object.assign(live, stroke(3));
  report("up");
  flushAnimationFrame();
  expect(drawn()).toBe(3);
});

it("saves the full stroke when settling a canvas while another view keeps the sketch open", async () => {
  const { doc, draw, drawn, view } = await drawingCanvas();
  draw(1);
  draw(2);
  const other = render(
    <CanvasVisible.Provider value={false}>
      <ExcalidrawCanvas document={SKETCH} readOnly={false} sceneDoc={doc} file={FILE} />
    </CanvasVisible.Provider>,
  );
  expect(drawn()).toBe(1);
  saveWaiting.mockClear();
  let savedVersion: unknown;
  saveWaiting.mockImplementationOnce(async () => {
    savedVersion = drawn();
  });
  view.unmount();
  expect(drawn()).toBe(2);
  expect(saveWaiting).toHaveBeenCalledExactlyOnceWith(FILE.workspaceId, [FILE.path]);
  expect(savedVersion).toBe(2);
  other.unmount();
  expect(saveWaiting).toHaveBeenCalledOnce();
});

it("writes the rest of a stroke to its own sketch when another replaces it", async () => {
  const { draw, drawn, view } = await drawingCanvas();
  const other = new Y.Doc();
  declareSceneRoots(other);
  draw(1);
  draw(2);
  view.rerender(<ExcalidrawCanvas document={SKETCH} readOnly={false} sceneDoc={other} />);
  act(() => vi.advanceTimersByTime(1000));
  expect(drawn()).toBe(2);
  expect(foldScene(other).elements).toEqual([]);
});

it("leaves the rest of a stroke in the document when editing stops, for the copy set aside", async () => {
  const { doc, draw, drawn, view } = await drawingCanvas();
  draw(1);
  draw(2);
  const change = excalidraw.props?.onChange as Change;
  view.rerender(<ExcalidrawCanvas document={SKETCH} readOnly sceneDoc={doc} file={FILE} />);
  expect(drawn()).toBe(2);
  act(() => change([rectangle(3, 3, 3)], {}, {}));
  act(() => vi.advanceTimersByTime(1000));
  view.unmount();
  expect(foldScene(doc).elements.map(({ id }) => id)).toEqual(["stroke"]);
});

it("keeps the drawn edit when someone else's has the same version and loses the tie", async () => {
  const { doc, draw, stroke } = await drawingCanvas();
  draw(1);
  draw(2);
  act(() => insertElementRevision(doc, { ...stroke(2), versionNonce: 90, x: 90 }));
  const shown = () =>
    (excalidraw.updateScene.mock.lastCall as unknown as [{ elements: unknown[] }])[0].elements;
  expect(shown()).toEqual([stroke(2)]);
  act(() => insertElementRevision(doc, { ...stroke(2), versionNonce: 1, x: 10 }));
  expect(shown()).toEqual([expect.objectContaining({ versionNonce: 1, x: 10 })]);
});

it("writes the rest of a stroke before its file moves, and not before another does", async () => {
  const { draw, drawn } = await drawingCanvas();
  draw(1);
  draw(2);
  await settleYDocDeliveries({ ...FILE, path: "other.excalidraw" });
  expect(drawn()).toBe(1);
  expect(await settleYDocDeliveries(FILE)).toBe(true);
  expect(drawn()).toBe(2);
});

it("writes the rest of a stroke before dohc quits", async () => {
  const { draw, drawn } = await drawingCanvas();
  draw(1);
  expect(hasPendingYDocDeliveries()).toBe(false);
  draw(2);
  expect(hasPendingYDocDeliveries()).toBe(true);
  await settleYDocDeliveries();
  expect(drawn()).toBe(2);
  expect(hasPendingYDocDeliveries()).toBe(false);
});
