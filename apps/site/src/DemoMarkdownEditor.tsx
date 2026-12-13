import { forwardRef, useEffect } from "react";
import { style as editorCss } from "../../desktop/node_modules/@tiptap/core/src/style";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
  type MarkdownEditorProps,
} from "../../desktop/src/renderer/editor/MarkdownEditor";

function ensureEditorCssInShadow() {
  const host = document.getElementById("desktop-demo");
  const shadow = host?.shadowRoot;
  if (!shadow || shadow.querySelector("style[data-demo-editor-css]")) return;
  const style = document.createElement("style");
  style.dataset.demoEditorCss = "";
  style.textContent = editorCss;
  shadow.prepend(style);
}

export const DemoMarkdownEditor = forwardRef<
  MarkdownEditorHandle,
  MarkdownEditorProps & {
    focusOnMount?: "start" | "end" | null;
    onFocused?: () => void;
  }
>(function DemoMarkdownEditor({ focusOnMount, onFocused, ...props }, ref) {
  useEffect(() => {
    ensureEditorCssInShadow();
  }, []);

  useEffect(() => {
    if (!focusOnMount) return;
    const frame = requestAnimationFrame(() => {
      if (typeof ref !== "function") ref?.current?.focus(focusOnMount);
      onFocused?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusOnMount, onFocused, ref]);

  return <MarkdownEditor {...props} ref={ref} />;
});

export default DemoMarkdownEditor;
