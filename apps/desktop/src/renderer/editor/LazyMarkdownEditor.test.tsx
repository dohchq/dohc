// @vitest-environment jsdom
import { StrictMode, forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorErrorBoundary } from "./EditorErrorBoundary";

let editorModule = {
  loads: 0,
  evaluated: false,
  mounts: 0,
  unmounts: 0,
  resolve: () => {},
  reject: (_error: unknown) => {},
};

// One handle per mount, like the real editor's, so a new handle means a remount.
const MarkdownEditorStub = forwardRef<{ getMarkdown: () => string }, { value: string }>(
  function MarkdownEditorStub(props, ref) {
    const value = useRef(props.value);
    value.current = props.value;
    useImperativeHandle(ref, () => ({ getMarkdown: () => value.current }), []);
    useEffect(() => {
      editorModule.mounts += 1;
      return () => {
        editorModule.unmounts += 1;
      };
    }, []);
    return <div data-testid="markdown-editor">{props.value}</div>;
  },
);

function editorProps(value: string) {
  return {
    value,
    onDirty: () => undefined,
    workspaceId: "workspace-1",
    path: "notes/a.md",
    knownFiles: [],
  };
}

async function requestedEditorModule() {
  await vi.waitFor(() => expect(editorModule.loads).toBe(1));
}

beforeEach(() => {
  editorModule = {
    loads: 0,
    evaluated: false,
    mounts: 0,
    unmounts: 0,
    resolve: () => {},
    reject: () => {},
  };
  vi.resetModules();
  vi.doMock("./MarkdownEditor", async () => {
    editorModule.loads += 1;
    await new Promise<void>((resolve, reject) => {
      editorModule.resolve = () => resolve();
      editorModule.reject = reject;
    });
    editorModule.evaluated = true;
    return { MarkdownEditor: MarkdownEditorStub };
  });
});

afterEach(() => {
  cleanup();
  vi.doUnmock("./MarkdownEditor");
  vi.restoreAllMocks();
});

describe("LazyMarkdownEditor", () => {
  it("keeps one failed import across Render again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { LazyMarkdownEditor } = await import("./LazyMarkdownEditor");
    render(
      <StrictMode>
        <EditorErrorBoundary resetKey="workspace-1:notes/a.md">
          <LazyMarkdownEditor {...editorProps("broken")} />
        </EditorErrorBoundary>
      </StrictMode>,
    );
    await requestedEditorModule();
    editorModule.reject("editor chunk failed to load");

    expect(await screen.findByTestId("editor-crash-recovery")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(error).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(screen.getByTestId("editor-crash-recovery")).toBeTruthy();
    expect(screen.queryByTestId("markdown-editor")).toBeNull();
    expect(editorModule.loads).toBe(1);
  });
});
