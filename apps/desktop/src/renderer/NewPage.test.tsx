// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { MarkdownEditorHandle } from "./editor/MarkdownEditor";
import type { PageEditor } from "./MarkdownView";
import { NewPage, type NewPageFile } from "./NewPage";

afterEach(cleanup);

function pageEditor() {
  const editor: MarkdownEditorHandle = {
    focus: vi.fn(),
    caret: vi.fn(() => null),
    getMarkdown: vi.fn(() => ""),
    replaceMarkdown: vi.fn(),
    insertTypedText: vi.fn(() => true),
  };
  return { editor, setIdentity: vi.fn<PageEditor["setIdentity"]>() };
}

function renderPage(held: { draft: string; body: string } = { draft: "", body: "" }) {
  const onLeaveTitle = vi.fn();
  const onHandedOff = vi.fn();
  const onBodyChange = vi.fn();
  let ready: ((editor: PageEditor | null) => void) | undefined;
  const file: NewPageFile = (onEditorReady) => {
    ready = onEditorReady;
    return <div data-testid="file-view" />;
  };
  const page = (withFile: boolean) => (
    <NewPage
      draft={held.draft}
      onDraftChange={() => undefined}
      body={held.body}
      onBodyChange={onBodyChange}
      onLeaveTitle={onLeaveTitle}
      file={withFile ? file : null}
      handedOff={false}
      onHandedOff={onHandedOff}
    />
  );
  const view = render(page(false));
  return {
    onLeaveTitle,
    onHandedOff,
    onBodyChange,
    fileExists: () => view.rerender(page(true)),
    editorReady: (editor: PageEditor | null) => act(() => ready?.(editor)),
  };
}

it("hands the title, the body and its caret to the editor at once, and steps aside", async () => {
  const user = userEvent.setup();
  const page = renderPage();
  await user.keyboard("Lisbon{Enter}Day one{Enter}Tram 28 x{Backspace}");
  page.fileExists();
  expect(screen.getByTestId("file-view").parentElement!.hasAttribute("inert")).toBe(true);

  const live = pageEditor();
  page.editorReady(live);
  expect(live.setIdentity).toHaveBeenCalledWith({ title: "Lisbon", icon: "" });
  expect(live.editor.insertTypedText).toHaveBeenCalledWith(
    "Day one\nTram 28 ",
    "Day one\nTram 28 ".length,
  );
  expect(live.editor.focus).toHaveBeenCalledWith(undefined);
  expect(screen.queryByTestId("new-page")).toBeNull();
  expect(screen.getByTestId("file-view").parentElement!.hasAttribute("inert")).toBe(false);
  expect(page.onHandedOff.mock.calls).toEqual([[true]]);

  // A later editor of the same file is the file's own.
  page.editorReady(pageEditor());
  expect(live.editor.insertTypedText).toHaveBeenCalledTimes(1);
});

it("says the editor did not take a body it refused, so the draft is kept elsewhere", async () => {
  const user = userEvent.setup();
  const page = renderPage();
  await user.keyboard("Lisbon{Enter}Day one");
  page.fileExists();
  const live = pageEditor();
  vi.mocked(live.editor.insertTypedText).mockReturnValue(false);
  page.editorReady(live);
  expect(live.editor.insertTypedText).toHaveBeenCalledWith("Day one", "Day one".length);
  expect(page.onHandedOff.mock.calls).toEqual([[false]]);
});

it("waits for an input method to finish before the editor takes the body", async () => {
  const user = userEvent.setup();
  const page = renderPage();
  await user.keyboard("{Enter}");
  page.fileExists();
  const body = screen.getByLabelText("Page body");
  fireEvent.compositionStart(body);
  const live = pageEditor();
  page.editorReady(live);
  expect(live.editor.insertTypedText).not.toHaveBeenCalled();
  expect(screen.getByTestId("new-page")).toBeTruthy();

  fireEvent.change(body, { target: { value: "東京" } });
  act(() => {
    fireEvent.compositionEnd(body);
  });
  expect(live.editor.insertTypedText).toHaveBeenCalledWith("東京", 2);
  expect(screen.queryByTestId("new-page")).toBeNull();
});
