import { engineSaveState } from "../workspaces/engineYDocSaveState";
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldScene } from "@dohc/excalidraw-scene";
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
          data-lazy={String(props.onLazyChange !== undefined)}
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
          <button
            type="button"
            data-testid="mock-drawing-lazy-change"
            onClick={() =>
              props.onLazyChange?.(() =>
                JSON.stringify({
                  type: "excalidraw",
                  version: 2,
                  source: "lazy-pane-a",
                  elements: [{ id: "lazy-a", type: "rectangle" }],
                  appState: {},
                  files: {},
                }),
              )
            }
          >
            Lazy change drawing
          </button>
        </div>
      );
    },
  };
});

import { FileInspector } from "./FileInspector";
import { pathAllows } from "./shell/pathAllows";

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

  it.each(["before", "after"] as const)(
    "adopts a pending lazy draft in a second drawing pane mounted %s the editing pane",
    async (position) => {
      const bridge = bridgeFor();
      vi.stubGlobal("dohcDesktop", bridge);
      const path = `plans/two-pane-${position}.excalidraw`;
      const paneA = <FileInspector key="a" workspaceId="ws-1" path={path} />;
      const paneB = <FileInspector key="b" workspaceId="ws-1" path={path} />;
      const view = render(<>{paneA}</>);

      const firstCanvas = await screen.findByTestId("mock-excalidraw-canvas");
      await waitFor(() => expect(firstCanvas.dataset.readOnly).toBe("false"));
      expect(firstCanvas.dataset.lazy).toBe("true");

      // Queue an unmaterialized lazy draft on pane A (within the 800ms autosave debounce).
      fireEvent.click(screen.getByTestId("mock-drawing-lazy-change"));

      // Mount pane B either before or after pane A in React tree order.
      view.rerender(
        position === "before" ? (
          <>
            {paneB}
            {paneA}
          </>
        ) : (
          <>
            {paneA}
            {paneB}
          </>
        ),
      );

      await waitFor(() => {
        const canvases = screen.getAllByTestId("mock-excalidraw-canvas");
        expect(canvases).toHaveLength(2);
        expect(canvases.every((node) => node.dataset.lazy === "false")).toBe(true);
        const peer = position === "before" ? canvases[0]! : canvases[1]!;
        expect(peer.dataset.source).toBe("lazy-pane-a");
      });

      view.unmount();
    },
  );
});
