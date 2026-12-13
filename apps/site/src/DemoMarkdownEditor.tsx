import { forwardRef, useEffect } from "react";
import { style as editorCss } from "../../desktop/node_modules/@tiptap/core/src/style";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
  type MarkdownEditorProps,
} from "../../desktop/src/renderer/editor/MarkdownEditor";
import type { DemoEditorFocusTarget } from "./demoEarlyCapture";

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
    focusOnMount?: DemoEditorFocusTarget | null;
    onFocused?: () => void;
  }
>(function DemoMarkdownEditor({ focusOnMount, onFocused, ...props }, ref) {
  useEffect(() => {
    ensureEditorCssInShadow();
  }, []);

  useEffect(() => {
    if (!focusOnMount) return;
    let frame2 = 0;
    // Wait two frames so injected TipTap styles and chrome decorations settle
    // before resolving pointer coordinates against the live ProseMirror DOM.
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        if (typeof ref !== "function") {
          if (typeof focusOnMount === "object") {
            const host = document.getElementById("desktop-demo");
            const pane = host?.shadowRoot?.querySelector<HTMLElement>("[data-dohc-doc-pane]");
            if (
              pane &&
              focusOnMount.paneScrollTop !== undefined &&
              pane.scrollTop !== focusOnMount.paneScrollTop
            ) {
              pane.scrollTop = focusOnMount.paneScrollTop;
            }
            const windowDelta =
              focusOnMount.scrollY !== undefined ? window.scrollY - focusOnMount.scrollY : 0;
            const paneDelta =
              focusOnMount.paneScrollTop !== undefined
                ? (pane?.scrollTop ?? 0) - focusOnMount.paneScrollTop
                : 0;
            ref?.current?.focus({
              x: focusOnMount.x,
              y: focusOnMount.y - windowDelta - paneDelta,
            });
          } else {
            ref?.current?.focus(focusOnMount);
          }
        }
        onFocused?.();
      });
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [focusOnMount, onFocused, ref]);

  return <MarkdownEditor {...props} ref={ref} />;
});

export default DemoMarkdownEditor;
