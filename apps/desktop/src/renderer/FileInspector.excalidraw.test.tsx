import { engineSaveState } from "../workspaces/engineYDocSaveState";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { declareSceneRoots, foldScene, insertElementRevision } from "@dohc/excalidraw-scene";
import * as Y from "yjs";
import type { ExcalidrawCanvasProps } from "./ExcalidrawCanvas";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import type {
  EngineYDocLineageReplacementEvent,
  EngineYDocSaveStateEvent,
} from "../ipc/bridgeContract";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

const canvas = vi.hoisted(() => ({
  props: null as null | Record<string, unknown>,
}));

vi.mock("./ExcalidrawCanvas", () => {
  return {
    default: (props: ExcalidrawCanvasProps) => {
      canvas.props = props as unknown as Record<string, unknown>;
      return (
        <div
          data-testid="mock-excalidraw-canvas"
          data-read-only={String(props.readOnly)}
          data-source={props.document.source ?? ""}
          data-files={Object.keys(props.document.files).join(",")}
          data-scene-doc={String(props.sceneDoc !== undefined)}
          data-presence-topic={props.presence?.topic ?? ""}
          data-scene-elements={
            props.sceneDoc ? String(foldScene(props.sceneDoc).elements.length) : ""
          }
        >
          <button
            type="button"
            data-testid="mock-drawing-change"
            onClick={() =>
              props.onChange?.(
                JSON.stringify({
                  type: "excalidraw",
                  version: 2,
                  source: "dohc-test",
                  elements: [{ id: "changed", type: "rectangle" }],
                  appState: {},
                  files: {},
                }),
              )
            }
          >
            Change drawing
          </button>
        </div>
      );
    },
  };
});

import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";
import { REPLACED_HISTORY_DRAFT_NOTICE } from "./fileInspectorUi";
import type { DraftFlush } from "./useAutosavedTextDraft";

const CONTENT_HASH = "a".repeat(64);
const WRITTEN_HASH = "b".repeat(64);

const ARTIFACT_DESCRIPTOR = {
  id: "file-1",
  mimeType: "image/png",
  created: 1,
  ref: "assets/excalidraw/image.png",
  sha256: "a".repeat(64),
  lastRetrieved: 2,
  version: 3,
};

function drawing(source: string, withFile = false): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source,
    elements: withFile ? [{ id: "image-1", type: "image", fileId: "file-1" }] : [],
    appState: {},
    files: withFile
      ? {
          "file-1": {
            id: "file-1",
            dataURL: "data:image/png;base64,iVBORw0KGgo=",
            mimeType: "image/png",
            created: 1,
            lastRetrieved: 1,
          },
        }
      : {},
  });
}

function bridgeFor(
  text = drawing("first", true),
  engineScene?: Y.Doc,
  artifactAssets: readonly (typeof ARTIFACT_DESCRIPTOR)[] = [],
) {
  const saveStateListeners = new Set<(event: EngineYDocSaveStateEvent) => void>();
  const lineageReplacementListeners = new Set<(event: EngineYDocLineageReplacementEvent) => void>();
  let sessionId: string | null = null;
  const drafts = draftFilesForTests();
  return {
    platform: "linux" as const,
    ...drafts.calls,
    drafts,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(async () => ({
      text,
      truncated: false,
      contentHash: CONTENT_HASH,
    })),
    writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(async () => ({
      status: "written",
      contentHash: WRITTEN_HASH,
    })),
    openEngineYDocSession: vi.fn<DohcDesktopBridge["openEngineYDocSession"]>(async (payload) => {
      sessionId = payload.sessionId;
      return engineScene
        ? {
            available: true,
            initialUpdate: Y.encodeStateAsUpdate(engineScene),
            artifactAssets: [...artifactAssets],
            lineageGeneration: 1,
          }
        : { available: false };
    }),
    closeEngineYDocSession: vi.fn(async () => undefined),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    readEngineYDocArtifactAsset: vi.fn<DohcDesktopBridge["readEngineYDocArtifactAsset"]>(
      async () => {
        throw new Error("The scene has no artifact assets.");
      },
    ),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(
      (listener: (event: EngineYDocLineageReplacementEvent) => void) => {
        lineageReplacementListeners.add(listener);
        return () => lineageReplacementListeners.delete(listener);
      },
    ),
    acknowledgeEngineYDocLineageReplacement: vi.fn(async () => ({
      accepted: true as const,
      updates: [],
    })),
    onEngineYDocSaveState: vi.fn((listener: (event: EngineYDocSaveStateEvent) => void) => {
      saveStateListeners.add(listener);
      return () => saveStateListeners.delete(listener);
    }),
    emitSaveState(state: import("../ipc/channels").EngineYDocSaveStateName, seq: number) {
      if (!sessionId) throw new Error("The scene session is not open.");
      for (const listener of saveStateListeners) {
        listener({
          sessionId,
          workspaceId: "ws-1",
          path: "notes/a.md",
          ...engineSaveState(state),
          seq,
        });
      }
    },
    emitLineageReplacement(
      update: Uint8Array,
      replacementAssets: readonly (typeof ARTIFACT_DESCRIPTOR)[] = [],
    ) {
      if (!sessionId) throw new Error("The scene session is not open.");
      for (const listener of lineageReplacementListeners) {
        listener({
          sessionId,
          update,
          recoveredPaths: [],
          artifactAssets: [...replacementAssets],
          lineageGeneration: 2,
        });
      }
    },
    openFileExternally: vi.fn(async () => undefined),
  };
}

describe("FileInspector Excalidraw view", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canvas.props = null;
    resetOrphanedDrafts();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          Object.defineProperty(navigator.clipboard, "lastText", {
            configurable: true,
            value: text,
            writable: true,
          });
        }),
        lastText: "",
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetOrphanedDrafts();
  });

  it("loads embedded files and saves canvas changes through the file writer", async () => {
    const bridge = bridgeFor();
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(<FileInspector workspaceId="ws-1" path="plans/architecture.excalidraw" />);

    const canvas = await screen.findByTestId("mock-excalidraw-canvas");
    expect(canvas.dataset.files).toBe("file-1");
    await waitFor(() => expect(canvas.dataset.readOnly).toBe("false"));
    fireEvent.click(screen.getByTestId("mock-drawing-change"));
    view.unmount();

    expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(1);
    expect(bridge.writeWorkspaceText).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "plans/architecture.excalidraw",
      text: expect.stringContaining('"id":"changed"'),
      expectedContentHash: CONTENT_HASH,
    });
  });

  it("keeps drawings read-only in shared views", async () => {
    const bridge = bridgeFor();
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(
      <FileInspector
        workspaceId="share-1"
        path="architecture.excalidraw"
        allows={pathAllows({ shareView: true }, "architecture.excalidraw")}
      />,
    );

    const canvas = await screen.findByTestId("mock-excalidraw-canvas");
    expect(canvas.dataset.readOnly).toBe("true");
    fireEvent.click(screen.getByTestId("mock-drawing-change"));
    view.unmount();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

  // Main sends this answer only for a Page today: it records outside writes
  // for notes, and a Sketch keeps its guarded close. The Sketch still follows
  // the same answer, so a later main change cannot leave it writable.
  it("takes no edits to a Sketch while its open waits on a change made outside dohc", async () => {
    const bridge = bridgeFor();
    bridge.openEngineYDocSession.mockImplementation(async () => ({
      available: false,
      outsideWriteWaiting: true,
    }));
    vi.stubGlobal("dohcDesktop", bridge);
    const onSurfaceReady = vi.fn();
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="plans/architecture.excalidraw"
        surfaceKey="sketch"
        onSurfaceReady={onSurfaceReady}
      />,
    );

    // A Sketch is read-only while it opens; the answer that matters is the
    // one the open settled on.
    await waitFor(() => expect(onSurfaceReady).toHaveBeenCalled());
    const canvas = await screen.findByTestId("mock-excalidraw-canvas");
    expect(canvas.dataset.readOnly).toBe("true");
    fireEvent.click(screen.getByTestId("mock-drawing-change"));
    view.unmount();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("does not parse or save a truncated drawing with embedded files", async () => {
    const bridge = bridgeFor('{"type":"excalidraw","elements":[');
    bridge.readWorkspaceText = vi.fn(async () => ({
      text: '{"type":"excalidraw","elements":[',
      truncated: true as const,
      contentHash: null,
    }));
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(<FileInspector workspaceId="ws-1" path="large.excalidraw" />);

    expect(await screen.findByTestId("view-drawing-truncated")).toBeTruthy();
    expect(screen.queryByTestId("mock-excalidraw-canvas")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open full file externally" }));
    expect(bridge.openFileExternally).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "large.excalidraw",
    });
    view.unmount();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("freezes and sets aside a drawing when its workspace becomes read-only", async () => {
    const scene = new Y.Doc();
    declareSceneRoots(scene);
    insertElementRevision(scene, {
      id: "shape",
      type: "rectangle",
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      index: "a0",
      x: 0,
    });
    const bridge = bridgeFor(drawing("engine"), scene);
    vi.stubGlobal("dohcDesktop", bridge);
    render(<FileInspector workspaceId="ws-1" path="drawing.excalidraw" />);

    const view = await screen.findByTestId("mock-excalidraw-canvas");
    const closesBeforeTransition = bridge.closeEngineYDocSession.mock.calls.length;
    const boundDoc = (canvas.props as unknown as ExcalidrawCanvasProps).sceneDoc!;
    act(() =>
      insertElementRevision(boundDoc, {
        id: "shape",
        type: "rectangle",
        version: 2,
        versionNonce: 2,
        isDeleted: false,
        index: "a0",
        x: 40,
      }),
    );
    await waitFor(() => expect(bridge.applyEngineYDocUpdate).toHaveBeenCalledOnce());

    act(() => bridge.emitSaveState("read-only", 1));

    await waitFor(() => expect(view.dataset.readOnly).toBe("true"));
    const chip = screen.getByTestId("drawing-save-state");
    expect(chip.dataset.state).toBe("read-only");
    expect(chip.title).toContain("edit was set aside");
    expect(screen.getByTestId("orphaned-draft-notice").textContent).toContain(
      "This sketch became read-only before your edit saved.",
    );
    expect(bridge.closeEngineYDocSession).toHaveBeenCalledTimes(closesBeforeTransition + 1);

    const sent = bridge.applyEngineYDocUpdate.mock.calls.length;
    act(() =>
      insertElementRevision(boundDoc, {
        id: "shape",
        type: "rectangle",
        version: 3,
        versionNonce: 3,
        isDeleted: false,
        index: "a0",
        x: 80,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(bridge.applyEngineYDocUpdate).toHaveBeenCalledTimes(sent);
  });

  it("offers Try again on the frozen drawing when storage refuses its earlier edits", async () => {
    const scene = new Y.Doc();
    declareSceneRoots(scene);
    const bridge = bridgeFor(drawing("engine"), scene);
    vi.stubGlobal("dohcDesktop", bridge);
    render(<FileInspector workspaceId="ws-1" path="drawing.excalidraw" />);
    await screen.findByTestId("mock-excalidraw-canvas");
    const retired = (canvas.props as unknown as ExcalidrawCanvasProps).sceneDoc!;
    act(() =>
      insertElementRevision(retired, {
        id: "shape-1",
        type: "rectangle",
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        index: "a0",
      }),
    );
    await waitFor(() => expect(bridge.applyEngineYDocUpdate).toHaveBeenCalledOnce());

    bridge.drafts.fail(new Error("No space left on device"));
    const winner = new Y.Doc();
    declareSceneRoots(winner);
    act(() => bridge.emitLineageReplacement(Y.encodeStateAsUpdate(winner)));
    const retry = await screen.findByTestId("drawing-save-state-action");
    expect(bridge.acknowledgeEngineYDocLineageReplacement).not.toHaveBeenCalled();
    // The same words as the Markdown chip (FileInspector.lineageRetry.test.tsx):
    // storage refused the edits, so nothing is set aside yet.
    expect(screen.getByTestId("drawing-save-state").getAttribute("title")).toBe(
      "dohc could not finish replacing this document. Storage refused the earlier edits.",
    );

    bridge.drafts.fail(null);
    fireEvent.click(retry);
    await waitFor(() =>
      expect(bridge.acknowledgeEngineYDocLineageReplacement).toHaveBeenCalledOnce(),
    );
    await waitFor(() => expect(screen.queryByTestId("drawing-save-state-action")).toBeNull());
    expect(screen.getByTestId("orphaned-draft-notice").textContent).toContain(
      REPLACED_HISTORY_DRAFT_NOTICE,
    );
  });

  it("waits for a live drawing's scene edits to reach the engine when the shell flushes drafts", async () => {
    const scene = new Y.Doc();
    declareSceneRoots(scene);
    const bridge = bridgeFor(drawing("disk"), scene);
    let release!: () => void;
    bridge.applyEngineYDocUpdate = vi.fn(
      () =>
        new Promise<{ accepted: true }>((resolve) => {
          release = () => resolve({ accepted: true });
        }),
    );
    vi.stubGlobal("dohcDesktop", bridge);
    let flush: DraftFlush | null = null;
    render(
      <FileInspector
        workspaceId="ws-1"
        path="drawing.excalidraw"
        registerDraftFlush={(registered) => {
          flush = registered;
        }}
      />,
    );
    const view = await screen.findByTestId("mock-excalidraw-canvas");
    await waitFor(() => expect(view.dataset.sceneDoc).toBe("true"));
    await waitFor(() => expect(view.dataset.readOnly).toBe("false"));
    const sceneDoc = canvas.props?.sceneDoc as Y.Doc;
    sceneDoc.transact(() =>
      insertElementRevision(sceneDoc, {
        id: "drawn",
        type: "rectangle",
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        index: "a0",
      }),
    );

    let flushed = false;
    const flushing = flush!().then(() => {
      flushed = true;
    });
    await act(async () => {});
    expect(bridge.applyEngineYDocUpdate).toHaveBeenCalledTimes(1);
    expect(flushed).toBe(false);
    release();
    await flushing;
  });
});
