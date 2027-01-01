// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubEditorLayout } from "./editorLayout.testSupport";
import { NoteName } from "./FirstLine";
import { liveNote } from "./liveNote.testSupport";
import { MarkdownEditor } from "./MarkdownEditor";

beforeEach(stubEditorLayout);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(markdown: string) {
  const heard = vi.fn();
  const { unmount } = render(
    <NoteName.Provider value={heard}>
      <MarkdownEditor
        value={markdown}
        onDirty={vi.fn()}
        workspaceId="workspace-1"
        path="Untitled.md"
        knownFiles={[]}
        collab={{ ydoc: liveNote(markdown), status: "connected", peerCount: 0, synced: true }}
      />
    </NoteName.Provider>,
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  return { editor: editor!, heard, unmount };
}

it.each([
  ["a heading", "# Night market\n\nBring cash", "Night market"],
  ["a task under a blank line", "\n\n- [ ] Book the *ferry*\n- [ ] Pack", "Book the ferry"],
  ["a page link", "[[plans/Launch.md|Launch plan]] on Friday", "Launch plan on Friday"],
  ["nothing", "", ""],
  ["a line before a break", "Tide table  \nHigh at noon", "Tide table"],
  ["the first line of code", "```\n\nnpm start\nnpm test\n```", "npm start"],
  ["a long line", "word ".repeat(40), "word ".repeat(16).trim() + "…"],
])("reports %s", async (_, markdown, line) => {
  const { heard } = await open(markdown);
  await waitFor(() => expect(heard).toHaveBeenLastCalledWith("line", line));
});

it("follows typing", async () => {
  const { editor, heard } = await open("Milk");
  act(() => void editor.commands.insertContentAt(1, "Oat "));
  await waitFor(() => expect(heard).toHaveBeenLastCalledWith("line", "Oat Milk"));
});

it("takes its line back when the note closes", async () => {
  const { heard, unmount } = await open("Milk");
  await waitFor(() => expect(heard).toHaveBeenLastCalledWith("line", "Milk"));
  unmount();
  expect(heard).toHaveBeenLastCalledWith("line", "");
});
