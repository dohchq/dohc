// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { declareSceneRoots, foldScene, insertElementRevision } from "@dohc/excalidraw-scene";
import { StrictMode } from "react";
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
  const scrollToContent = vi.fn();
  const view = { loading: false, elements: [] as unknown[], listeners: new Set<() => void>() };
  const fitApi = {
    getSceneElements: () => view.elements,
    getAppState: () => ({ isLoading: view.loading }),
    onChange: (listener: () => void) => {
      view.listeners.add(listener);
      return () => {
        view.listeners.delete(listener);
      };
    },
    scrollToContent,
  };
  const defaultApi = { updateScene, addFiles, ...fitApi };
  let currentApi = defaultApi;
  return {
    updateScene,
    addFiles,
    scrollToContent,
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
    Excalidraw: (props: Record<string, unknown>) => {
      excalidraw.props = props;
      excalidraw.beginRender();
      try {
        excalidraw.receiveApiCallback(props.excalidrawAPI as ((api: unknown) => void) | undefined);
      } finally {
        excalidraw.endRender();
      }
      return null;
    },
    restore: vi.fn(),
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
  excalidraw.scrollToContent.mockReset();
  excalidraw.view.loading = false;
  excalidraw.view.elements = [];
  excalidraw.view.listeners.clear();
  excalidraw.props = null;
  excalidraw.resetApiDelivery();
});

it("rejects hydration once Excalidraw replaces its imperative API", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  let resolveRetired!: (files: never) => void;
  const retired = new Promise<never>((resolve) => {
    resolveRetired = resolve;
  });
  const hydrateAssets = vi
    .fn()
    .mockImplementationOnce(() => retired)
    .mockImplementationOnce(() => new Promise<never>(() => {}));
  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
      hydrateAssets={hydrateAssets}
    />,
  );
  await waitFor(() => expect(hydrateAssets).toHaveBeenCalledOnce());

  const replacementAddFiles = vi.fn();
  const replacementApi = {
    updateScene: excalidraw.updateScene,
    addFiles: replacementAddFiles,
    ...excalidraw.fitApi,
  };
  excalidraw.replaceApi(replacementApi);
  const replaceApi = excalidraw.props?.excalidrawAPI as (api: typeof replacementApi) => void;
  await act(async () => {
    // Resolve first so its continuation is already queued when the callback
    // replaces apiRef. The readyApi state update has not committed yet, so
    // only the exact imperative-API identity check can reject these files.
    resolveRetired([{ id: "retired", dataURL: "data:image/png;base64,QQ==" }] as never);
    replaceApi(replacementApi);
    await retired;
  });

  expect(excalidraw.addFiles).not.toHaveBeenCalled();
  expect(replacementAddFiles).not.toHaveBeenCalled();
  await waitFor(() => expect(hydrateAssets).toHaveBeenCalledTimes(2));
  expect(replacementAddFiles).not.toHaveBeenCalled();
});

it("keeps one scene, hydration, and presence binding through Strict Mode replay", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  const presence = trackedPresenceTransport();
  const hydrateAssets = vi.fn(
    async () => [{ id: "image", dataURL: "data:image/png;base64,QQ==" }] as never,
  );

  render(
    <StrictMode>
      <ExcalidrawCanvas
        document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
        readOnly={false}
        sceneDoc={doc}
        hydrateAssets={hydrateAssets}
        presence={{
          topic: "scene-1",
          clientId: "client-1",
          displayName: "Alice",
          transport: presence.transport,
        }}
      />
    </StrictMode>,
  );

  await waitFor(() => {
    expect(excalidraw.addFiles).toHaveBeenCalledOnce();
    expect(presence.activePolls()).toBe(1);
  });
  expect(presence.pollCalls()).toBe(1);

  excalidraw.updateScene.mockClear();
  act(() => insertElementRevision(doc, rectangle(1, 10, 20)));
  expect(excalidraw.updateScene).toHaveBeenCalledWith(
    expect.objectContaining({
      elements: [expect.objectContaining({ id: "shape", x: 20 })],
      captureUpdate: "never",
    }),
  );
  expect(presence.activePolls()).toBe(1);
  expect(presence.pollCalls()).toBe(1);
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

it("hydrates a tombstoned image before a remote undo revives it", async () => {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  insertElementRevision(doc, {
    id: "image-element",
    type: "image",
    version: 2,
    versionNonce: 2,
    isDeleted: true,
    index: "a0",
    fileId: "image-file",
  });
  const hydrateAssets = vi.fn(
    async () =>
      [
        {
          id: "image-file",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,AQID",
          created: 1,
        },
      ] as never,
  );

  render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={doc}
      hydrateAssets={hydrateAssets}
    />,
  );

  await vi.waitFor(() => expect(excalidraw.addFiles).toHaveBeenCalledOnce());
  excalidraw.updateScene.mockClear();
  act(() =>
    insertElementRevision(doc, {
      id: "image-element",
      type: "image",
      version: 3,
      versionNonce: 3,
      isDeleted: false,
      index: "a0",
      fileId: "image-file",
    }),
  );

  expect(excalidraw.updateScene).toHaveBeenCalledWith(
    expect.objectContaining({
      elements: [
        expect.objectContaining({
          id: "image-element",
          fileId: "image-file",
          isDeleted: false,
        }),
      ],
    }),
  );
  expect(hydrateAssets).toHaveBeenCalledOnce();
  expect(excalidraw.addFiles).toHaveBeenCalledOnce();
});

it("drops asset hydration that resolves after the scene changes", async () => {
  const firstDoc = new Y.Doc();
  const secondDoc = new Y.Doc();
  declareSceneRoots(firstDoc);
  declareSceneRoots(secondDoc);
  let resolveFirst!: (files: never) => void;
  let resolveSecond!: (files: never) => void;
  const first = new Promise<never>((resolve) => {
    resolveFirst = resolve;
  });
  const second = new Promise<never>((resolve) => {
    resolveSecond = resolve;
  });
  const view = render(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={firstDoc}
      hydrateAssets={() => first}
    />,
  );
  view.rerender(
    <ExcalidrawCanvas
      document={parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
      readOnly={false}
      sceneDoc={secondDoc}
      hydrateAssets={() => second}
    />,
  );

  await act(async () => {
    resolveSecond([{ id: "current", dataURL: "data:image/png;base64,Qg==" }] as never);
    await second;
  });
  await act(async () => {
    resolveFirst([{ id: "stale", dataURL: "data:image/png;base64,QQ==" }] as never);
    await first;
  });

  expect(
    excalidraw.addFiles,
    "omit the response guard's cleanup invalidation. The retired scene's asset reaches the current Excalidraw API as a second addFiles.",
  ).toHaveBeenCalledTimes(1);
  expect(excalidraw.addFiles).toHaveBeenCalledWith([expect.objectContaining({ id: "current" })]);
});
