// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { declareSceneRoots, foldScene, insertElementRevision } from "@dohc/excalidraw-scene";
import * as Y from "yjs";
import type { PresenceTransport } from "./collab/presenceChannel";

const excalidraw = vi.hoisted(() => {
  let rendering = false;
  let apiHeld = false;
  let pendingApiCallback: ((api: unknown) => void) | null = null;
  const updateScene = vi.fn(() => {
    if (rendering) {
      throw new Error("The Excalidraw API was used during child render.");
    }
  });
  const addFiles = vi.fn();
  const setViewport = vi.fn();
  const view = { loading: false, elements: [] as unknown[], listeners: new Set<() => void>() };
  const fitApi = {
    getSceneElements: () => view.elements,
    getSceneElementsIncludingDeleted: () => view.elements,
    getAppState: () => ({ isLoading: view.loading, width: 800, height: 600 }),
    onChange: (listener: () => void) => {
      view.listeners.add(listener);
      return () => {
        view.listeners.delete(listener);
      };
    },
    setViewport,
  };
  const defaultApi = { updateScene, addFiles, ...fitApi };
  let currentApi = defaultApi;
  return {
    updateScene,
    addFiles,
    setViewport,
    view,
    fitApi,
    notifyChange: () => {
      for (const listener of [...view.listeners]) listener();
    },
    get api() {
      return currentApi;
    },
    props: null as null | Record<string, unknown>,
    beginRender: () => {
      rendering = true;
    },
    endRender: () => {
      rendering = false;
    },
    holdApi: () => {
      apiHeld = true;
    },
    deliverApi: () => {
      apiHeld = false;
      const callback = pendingApiCallback;
      pendingApiCallback = null;
      callback?.(excalidraw.api);
    },
    receiveApiCallback: (callback: ((api: unknown) => void) | undefined) => {
      if (!callback) return;
      if (apiHeld) {
        pendingApiCallback = callback;
      } else {
        callback(excalidraw.api);
      }
    },
    replaceApi: (replacement: typeof defaultApi) => {
      currentApi = replacement;
    },
    resetApiDelivery: () => {
      currentApi = defaultApi;
      apiHeld = false;
      pendingApiCallback = null;
    },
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
  vi.unstubAllGlobals();
  excalidraw.updateScene.mockReset();
  excalidraw.addFiles.mockReset();
  excalidraw.setViewport.mockReset();
  excalidraw.view.loading = false;
  excalidraw.view.elements = [];
  excalidraw.view.listeners.clear();
  excalidraw.props = null;
  excalidraw.resetApiDelivery();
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
  const before = Y.encodeStateVector(doc);
  act(() => staleOnChange([rectangle(1, 10, 20)], {}, {}));
  expect(animationFrames.size).toBe(1);

  view.rerender(
    <ExcalidrawCanvas document={document} readOnly sceneDoc={doc} presence={collaboration} />,
  );

  expect(excalidraw.props?.viewModeEnabled).toBe(true);
  expect(excalidraw.props?.onChange).toBeUndefined();
  expect(animationFrames.size).toBe(0);
  act(() => staleOnChange([rectangle(1, 10, 20)], {}, {}));
  flushAnimationFrame();
  expect(Y.encodeStateAsUpdate(doc, before)).toHaveLength(2);
  await waitFor(() => {
    expect(excalidraw.props?.isCollaborating).toBe(false);
    expect(presence.activePolls()).toBe(0);
  });
  expect(presence.leaveCalls()).toBe(1);
});

it("removes a refused image while keeping an ordinary scene change", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  const onAssetRefusedChange = vi.fn();
  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
      onAssetRefusedChange={onAssetRefusedChange}
    />,
  );
  await waitFor(() => expect(excalidraw.updateScene).toHaveBeenCalled());
  excalidraw.updateScene.mockClear();
  const onChange = excalidraw.props?.onChange as (
    elements: readonly unknown[],
    appState: Record<string, unknown>,
    files: Record<string, unknown>,
  ) => void;
  const unsupportedImage = {
    id: "image-element",
    type: "image",
    version: 1,
    versionNonce: 20,
    isDeleted: false,
    index: "a1",
    fileId: "image",
  };

  act(() =>
    onChange(
      [rectangle(1, 10, 20), unsupportedImage],
      {},
      { image: { dataURL: "data:image/png;base64,SECRET" } },
    ),
  );
  flushAnimationFrame();

  expect(foldScene(doc).elements).toEqual([rectangle(1, 10, 20)]);
  expect(onAssetRefusedChange).toHaveBeenCalledWith(true);
  expect(excalidraw.updateScene).toHaveBeenLastCalledWith(
    expect.objectContaining({
      elements: [expect.objectContaining({ id: "shape" })],
      captureUpdate: "never",
    }),
  );
  expect(excalidraw.props?.UIOptions).toMatchObject({ tools: { image: false } });

  act(() => onChange([rectangle(2, 30, 40)], {}, {}));
  flushAnimationFrame();
  expect(onAssetRefusedChange).toHaveBeenLastCalledWith(false);
});
