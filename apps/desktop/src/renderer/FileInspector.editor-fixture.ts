import { EditorView } from "@codemirror/view";
import { act, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { AUTOSAVE_DEBOUNCE_MS } from "./useAutosavedTextDraft";

// A text view's test id appears one commit before CodeMirror exists: the view
// creates its EditorView — and with it `.cm-content` — in a passive effect. A
// `querySelector` on the render that found the test id therefore returns null
// often enough to matter, and an `as HTMLElement` cast would hide that null
// until a later line failed on it. Waiting for the element is the honest read,
// and it is what every interaction here needs anyway: no user can click into an
// editor that has not been built.
export async function textEditorContent(host: HTMLElement): Promise<HTMLElement> {
  return await waitFor(() => {
    const content = host.querySelector(".cm-content");
    if (!(content instanceof HTMLElement)) {
      throw new Error("CodeMirror has not mounted .cm-content yet");
    }
    return content;
  });
}

export function codeEditorView(host: HTMLElement): EditorView {
  const content = host.querySelector(".cm-content");
  if (!(content instanceof HTMLElement)) {
    throw new Error("CodeMirror has not mounted .cm-content yet");
  }
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("CodeMirror has not attached an EditorView");
  return view;
}

export function codeEditorText(host: HTMLElement): string {
  return codeEditorView(host).state.doc.toString();
}

export function replaceCodeEditorText(host: HTMLElement, text: string): void {
  const view = codeEditorView(host);
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    });
  });
}

export function appendCodeEditorText(host: HTMLElement, text: string): void {
  const view = codeEditorView(host);
  act(() => {
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      selection: { anchor: view.state.doc.length + text.length },
    });
  });
}

export async function typeInMarkdownEditor(
  user: ReturnType<typeof userEvent.setup>,
  editor: HTMLElement,
  text: string,
): Promise<void> {
  if (editor.classList.contains("dohc-code-editor")) {
    await textEditorContent(editor);
    appendCodeEditorText(editor, text);
    return;
  }
  await user.type(editor, text);
}

export async function findTextEditorContent(): Promise<HTMLElement> {
  return await textEditorContent(await screen.findByTestId("view-text-editor"));
}

// One fake frame stays below the autosave delay.

export const ONE_FRAME_MS = 20;

export async function advanceAutosaveDebounce(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
  });
}

// Let React and the editor advance while tests explicitly drive the save timer.
export function useAutoAdvancingFakeTimers(): void {
  vi.useFakeTimers({ shouldAdvanceTime: true });
}

// The DOM/layout stubs Tiptap + CodeMirror need under jsdom — shared by every
// describe that renders an editor surface.
export function stubEditorGlobals() {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 16)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
}

// The edit toggle is `disabled={readOnly || opening}`, and a click on a
// disabled button does nothing and does not retry. view-markdown renders while
// the engine open is still answering, so a click fired the moment the button
// exists is dropped whenever the open has not answered yet, and the wait for
// the source surface then times out on a toggle that never happened. Clicking
// a mode toggle more than once is not a fix — the modes cycle — so the enabled
// button is the thing to wait for.
export async function findEnabledMarkdownEditToggle(): Promise<HTMLElement> {
  return await waitFor(() => {
    const toggle = screen.getByTestId("markdown-edit-toggle");
    if (
      (toggle instanceof HTMLButtonElement && toggle.disabled) ||
      toggle.getAttribute("aria-disabled") === "true"
    ) {
      throw new Error("markdown-edit-toggle is still disabled — the document is opening");
    }
    return toggle;
  });
}

export async function findSourceEditor(): Promise<HTMLElement> {
  return await waitFor(() => {
    const editor = screen.getByTestId("markdown-editor");
    if (!editor.classList.contains("dohc-code-editor")) {
      throw new Error(
        "markdown-editor is the WYSIWYG surface — the source toggle has not landed yet",
      );
    }
    codeEditorView(editor);
    return editor;
  });
}

// Presses the page's own Edit toggle, which walks read, editor and source,
// until the source editor shows. Each press waits for the mode to change.
export async function openSourceView(): Promise<void> {
  for (let press = 0; press < 3; press += 1) {
    if (screen.queryByTestId("markdown-editor")?.classList.contains("dohc-code-editor")) return;
    const toggle = await findEnabledMarkdownEditToggle();
    const label = toggle.textContent;
    act(() => toggle.click());
    await waitFor(() =>
      expect(screen.getByTestId("markdown-edit-toggle").textContent).not.toBe(label),
    );
  }
  await findSourceEditor();
}
