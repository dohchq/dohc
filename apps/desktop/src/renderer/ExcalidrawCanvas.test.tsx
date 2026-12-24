// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const excalidraw = vi.hoisted(() => ({
  lastOnChange: null as
    | null
    | ((
        elements: readonly unknown[],
        appState: Record<string, unknown>,
        files: Record<string, unknown>,
      ) => void),
  restoreElements: vi.fn((elements: readonly unknown[]) => elements),
  restoreAppState: vi.fn((appState: Record<string, unknown>) => appState),
  serializeAsJSON: vi.fn(
    (
      elements: readonly unknown[],
      appState: Record<string, unknown>,
      files: Record<string, unknown>,
    ) => JSON.stringify({ type: "excalidraw", elements, appState, files }),
  ),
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
    getNonDeletedElements: (elements: readonly { isDeleted?: boolean }[]) =>
      elements.filter((e) => !e.isDeleted),
    isInvisiblySmallElement: () => false,
    restoreAppState: excalidraw.restoreAppState,
    restoreElements: excalidraw.restoreElements,
    serializeAsJSON: excalidraw.serializeAsJSON,
    Excalidraw: (props: {
      onChange?: (
        elements: readonly unknown[],
        appState: Record<string, unknown>,
        files: Record<string, unknown>,
      ) => void;
    }) => {
      excalidraw.lastOnChange = props.onChange ?? null;
      return (
        <button
          type="button"
          data-testid="mock-upstream-excalidraw"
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
      );
    },
  };
});

import ExcalidrawCanvas from "./ExcalidrawCanvas";

afterEach(() => {
  cleanup();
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

  it("detects in-place element mutations on the same object reference", () => {
    const rect = {
      id: "rect-1",
      type: "rectangle",
      x: 10,
      y: 20,
      version: 1,
      versionNonce: 101,
      updated: 1000,
      isDeleted: false,
    };
    const elements = [rect];
    const appState = { viewBackgroundColor: "#ffffff" };
    const onLazyChange = vi.fn();
    render(
      <ExcalidrawCanvas
        document={{ ...document, elements, appState }}
        readOnly={false}
        onLazyChange={onLazyChange}
      />,
    );

    // No-op pan/selection change with identical element revisions must be skipped.
    excalidraw.lastOnChange?.(elements, { ...appState, scrollX: 40 }, {});
    expect(onLazyChange).not.toHaveBeenCalled();

    // Mutate the element object in place, as Excalidraw does during drags.
    rect.x = 55;
    rect.version = 2;
    rect.versionNonce = 202;
    rect.updated = 2000;
    excalidraw.lastOnChange?.(elements, appState, {});

    expect(onLazyChange).toHaveBeenCalledTimes(1);
    const serialize = onLazyChange.mock.calls[0]![0] as () => string;
    expect(JSON.parse(serialize()).elements[0].x).toBe(55);
  });

  it("leaves deleted elements out of the file", () => {
    const kept = { id: "kept", type: "rectangle", version: 1, versionNonce: 1 };
    const deleted = { id: "gone", type: "text", text: "Private", version: 2, versionNonce: 2 };
    const onChange = vi.fn();
    const view = render(
      <ExcalidrawCanvas document={document} readOnly={false} onChange={onChange} />,
    );
    excalidraw.lastOnChange?.([kept, { ...deleted, isDeleted: true }], {}, {});
    expect(JSON.parse(onChange.mock.calls[0]![0]).elements).toEqual([kept]);
    view.unmount();

    const onLazyChange = vi.fn();
    render(<ExcalidrawCanvas document={document} readOnly={false} onLazyChange={onLazyChange} />);
    excalidraw.lastOnChange?.([kept, { ...deleted, isDeleted: true }], {}, {});
    const serialize = onLazyChange.mock.calls[0]![0] as () => string;
    expect(JSON.parse(serialize()).elements).toEqual([kept]);
  });
});
