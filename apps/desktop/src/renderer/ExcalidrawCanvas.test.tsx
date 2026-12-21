// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const excalidraw = vi.hoisted(() => ({
  restore: vi.fn(
    (document: {
      elements: unknown[];
      appState: Record<string, unknown>;
      files: Record<string, unknown>;
    }) => document,
  ),
  serializeAsJSON: vi.fn(
    (
      elements: readonly unknown[],
      appState: Record<string, unknown>,
      files: Record<string, unknown>,
    ) => JSON.stringify({ type: "excalidraw", elements, appState, files }),
  ),
}));

const drawingLink = vi.hoisted(() => ({
  href: "https://example.com/drawing",
  preventDefault: vi.fn(),
}));

vi.mock("@excalidraw/excalidraw", () => {
  const MainMenu = Object.assign(
    ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    {
      DefaultItems: {
        ClearCanvas: () => null,
        SaveAsImage: () => null,
        ChangeCanvasBackground: () => null,
        Help: () => null,
      },
    },
  );
  return {
    MainMenu,
    restore: excalidraw.restore,
    serializeAsJSON: excalidraw.serializeAsJSON,
    Excalidraw: (props: {
      viewModeEnabled?: boolean;
      autoFocus?: boolean;
      theme?: "light" | "dark";
      onLinkOpen?: (
        element: { id: string; link: string },
        event: { preventDefault(): void },
      ) => void;
      onChange?: (
        elements: readonly unknown[],
        appState: Record<string, unknown>,
        files: Record<string, unknown>,
      ) => void;
    }) => (
      <div>
        <button
          type="button"
          data-testid="mock-upstream-excalidraw"
          data-read-only={String(props.viewModeEnabled)}
          data-auto-focus={String(props.autoFocus)}
          data-theme={props.theme}
          onClick={() =>
            props.onChange?.(
              [{ id: "image-1", type: "image", fileId: "file-1" }],
              { viewBackgroundColor: "#ffffff" },
              {
                "file-1": {
                  id: "file-1",
                  dataURL: "data:image/png;base64,iVBORw0KGgo=",
                  mimeType: "image/png",
                },
              },
            )
          }
        >
          Drawing
        </button>
        <button
          type="button"
          data-testid="mock-drawing-link"
          onClick={() =>
            props.onLinkOpen?.(
              { id: "linked", link: drawingLink.href },
              { preventDefault: drawingLink.preventDefault },
            )
          }
        >
          Link
        </button>
      </div>
    ),
  };
});

import ExcalidrawCanvas from "./ExcalidrawCanvas";

beforeEach(() => {
  drawingLink.href = "https://example.com/drawing";
});

afterEach(() => {
  cleanup();
  delete globalThis.document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ExcalidrawCanvas", () => {
  const document = {
    type: "excalidraw" as const,
    version: 2,
    elements: [],
    appState: {},
    files: {},
  };

  it("serializes the embedded files returned with a scene change", () => {
    const onChange = vi.fn();
    render(<ExcalidrawCanvas document={document} readOnly={false} onChange={onChange} />);

    fireEvent.click(screen.getByTestId("mock-upstream-excalidraw"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(JSON.parse(onChange.mock.calls[0]![0]).files["file-1"]).toMatchObject({
      dataURL: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    });
  });

  it("defers serializeAsJSON until materialized when onLazyChange is provided", () => {
    const onLazyChange = vi.fn();
    render(<ExcalidrawCanvas document={document} readOnly={false} onLazyChange={onLazyChange} />);

    expect(excalidraw.serializeAsJSON).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("mock-upstream-excalidraw"));
    expect(onLazyChange).toHaveBeenCalledTimes(1);
    expect(excalidraw.serializeAsJSON).not.toHaveBeenCalled();

    const serialize = onLazyChange.mock.calls[0]![0] as () => string;
    const serialized = serialize();
    expect(excalidraw.serializeAsJSON).toHaveBeenCalledTimes(1);
    expect(JSON.parse(serialized).files["file-1"]).toMatchObject({
      dataURL: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    });
  });

  it("opens links through the audited desktop bridge", async () => {
    const openExternalUrl = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", { openExternalUrl });
    render(<ExcalidrawCanvas document={document} readOnly={false} />);

    fireEvent.click(screen.getByTestId("mock-drawing-link"));
    // The open waits on the confirm gate, so it lands a microtask later.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(openExternalUrl).toHaveBeenCalledWith({
      url: "https://example.com/drawing",
    });
    expect(drawingLink.preventDefault).toHaveBeenCalledOnce();
  });
});
