// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { MarkdownEditor } from "./MarkdownEditor";

const NOTE = "# plain.md\n\nAn ordinary paragraph.\n";

function LiveEditor({ ydoc }: { ydoc: Y.Doc }) {
  return (
    <MarkdownEditor
      value=""
      onDirty={vi.fn()}
      workspaceId="workspace-1"
      path="plain.md"
      knownFiles={[]}
      collab={{ ydoc, status: "connected", peerCount: 0, synced: true }}
    />
  );
}

afterEach(() => {
  cleanup();
});

describe("MarkdownEditor autolink in a live document", () => {
  it("opens a note headed by a word that reads as a web address without changing it", async () => {
    const ydoc = markdownToYDoc(NOTE);
    const updates: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array) => updates.push(update));
    try {
      render(<LiveEditor ydoc={ydoc} />);
      expect(await screen.findByText("plain.md")).toBeTruthy();
      expect(yDocToMarkdown(ydoc)).toBe(NOTE);
      expect(updates).toEqual([]);
    } finally {
      ydoc.destroy();
    }
  });
});
