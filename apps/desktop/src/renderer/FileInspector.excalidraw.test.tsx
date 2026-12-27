// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExcalidrawCanvasProps } from "./ExcalidrawCanvas";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

vi.mock("./ExcalidrawCanvas", () => {
  return {
    default: (props: ExcalidrawCanvasProps) => {
      return (
        <div
          data-testid="mock-excalidraw-canvas"
          data-read-only={String(props.readOnly)}
          data-lazy={String(props.onLazyChange !== undefined)}
          data-source={props.document.source ?? ""}
          data-files={Object.keys(props.document.files).join(",")}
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

function bridgeFor(text = drawing("first", true)) {
  const drafts = draftFilesForTests();
  return {
    platform: "linux" as const,
    ...drafts.calls,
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
    openEngineYDocSession: async () => ({ available: false }),
    closeEngineYDocSession: vi.fn(async () => undefined),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: () => () => undefined,
    onEngineYDocSaveState: () => () => undefined,
    openFileExternally: vi.fn(async () => undefined),
  };
}

describe("FileInspector Excalidraw view", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOrphanedDrafts();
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

  it("adopts a pending lazy draft in a second drawing pane mounted before the editing pane", async () => {
    const bridge = bridgeFor();
    vi.stubGlobal("dohcDesktop", bridge);
    const path = "plans/two-pane.excalidraw";
    const paneA = <FileInspector key="a" workspaceId="ws-1" path={path} />;
    const paneB = <FileInspector key="b" workspaceId="ws-1" path={path} />;
    const view = render(<>{paneA}</>);

    const firstCanvas = await screen.findByTestId("mock-excalidraw-canvas");
    await waitFor(() => expect(firstCanvas.dataset.readOnly).toBe("false"));
    expect(firstCanvas.dataset.lazy).toBe("true");

    // Queue an unmaterialized lazy draft on pane A (within the 800ms autosave debounce).
    fireEvent.click(screen.getByTestId("mock-drawing-lazy-change"));

    // Mount pane B before pane A in React tree order.
    view.rerender(
      <>
        {paneB}
        {paneA}
      </>,
    );

    await waitFor(() => {
      const canvases = screen.getAllByTestId("mock-excalidraw-canvas");
      expect(canvases).toHaveLength(2);
      expect(canvases.every((node) => node.dataset.lazy === "false")).toBe(true);
      expect(canvases[0]!.dataset.source).toBe("lazy-pane-a");
    });

    view.unmount();
  });
});
