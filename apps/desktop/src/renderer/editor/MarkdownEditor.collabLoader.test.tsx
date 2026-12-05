// @vitest-environment jsdom
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorErrorBoundary } from "./EditorErrorBoundary";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { MarkdownEditor } from "./MarkdownEditor";

const collaborationModule = vi.hoisted(() => ({ loads: 0 }));

vi.mock("@dohc/ydoc-projection/body-sequence-tiptap", () => {
  collaborationModule.loads += 1;
  throw "collaboration module failed to load";
});

function CollaborationEditor({ ydoc }: { ydoc: Y.Doc }) {
  return (
    <EditorErrorBoundary resetKey="workspace-1:notes/recovery.md">
      <MarkdownEditor
        value="Recovered"
        onDirty={vi.fn()}
        workspaceId="workspace-1"
        path="notes/recovery.md"
        knownFiles={[]}
        collab={{
          ydoc,
          status: "connected",
          peerCount: 0,
          synced: true,
        }}
      />
    </EditorErrorBoundary>
  );
}

beforeEach(() => {
  collaborationModule.loads = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MarkdownEditor collaboration loader", () => {
  it("contains a failed shared import across editor recovery attempts", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ydoc = markdownToYDoc("Recovered");

    try {
      render(
        <StrictMode>
          <CollaborationEditor ydoc={ydoc} />
        </StrictMode>,
      );

      expect(await screen.findByTestId("editor-crash-recovery")).toBeTruthy();
      expect(screen.queryByTestId("markdown-editor")).toBeNull();
      expect(error.mock.calls.some((call) => call[1] instanceof Error)).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Try again" }));

      expect(await screen.findByTestId("editor-crash-recovery")).toBeTruthy();
      expect(screen.queryByTestId("markdown-editor")).toBeNull();
      expect(collaborationModule.loads).toBe(1);
    } finally {
      ydoc.destroy();
    }
  });
});
