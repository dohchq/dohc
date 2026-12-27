import { Code, Eye } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { hasBlockingModal, topModalPanel } from "./modalFocus";
import { focusedElementIn } from "./ui/focusedElement";
import { SandboxedVisualFrame } from "./SandboxedVisualFrame";
import { TextEditorView } from "./TextEditorView";
import { PendingState } from "./ui/PendingState";
import { ViewModes } from "./fileInspectorUi";
import type { SegmentedOption } from "./ui/SegmentedControl";

// Whether the workspace's latest files are known to be in an app or not:
// pending while their list is on its way, unknown when it failed or cannot
// be read.
export type AppLookup = "known" | "pending" | "unknown";

type HtmlMode = "preview" | "source";
const HTML_MODES: ReadonlyArray<SegmentedOption<HtmlMode>> = [
  { value: "preview", label: "Preview", icon: Eye },
  { value: "source", label: "Source", icon: Code },
];

function covered(view: HTMLElement) {
  return hasBlockingModal() && !topModalPanel()?.contains(view);
}

// An .html file shows as its page or its source. A file in an app's folder
// opens on its source. A file someone shared waits for Run preview.
export function HtmlPreviewView(
  props: ComponentProps<typeof TextEditorView> & {
    inApp?: boolean;
    // Unless known, the preview waits while the app list is on its way, and
    // waits for Run preview when it cannot come. Known by default.
    appLookup?: AppLookup;
    receivedShare?: boolean;
    onOpenExternally?: () => void;
  },
) {
  const { inApp, appLookup = "known", receivedShare, onOpenExternally, ...text } = props;
  // An app's file opens on its source until a person picks; the app list can
  // arrive after the file opens.
  const [chosen, setChosen] = useState<HtmlMode | null>(null);
  // A search hit lands on its line, which only the source shows.
  const mode =
    text.scrollLine === undefined ? (chosen ?? (inApp ? "source" : "preview")) : "source";
  useEffect(() => {
    if (text.scrollLine !== undefined) setChosen("source");
  }, [text.scrollLine]);
  const view = useRef<HTMLDivElement>(null);
  const focusAfterShortcut = useRef(false);
  function switchWithShortcut(next: HtmlMode) {
    focusAfterShortcut.current = true;
    setChosen(next);
  }
  useLayoutEffect(() => {
    if (!focusAfterShortcut.current) return;
    focusAfterShortcut.current = false;
    const root = view.current;
    if (!root || covered(root)) return;
    // In a widget the mode controls live in a menu, and a read-only or
    // loading editor may not take focus. Keep the shortcut in this file.
    if (mode === "source") {
      const editor = root.querySelector<HTMLElement>('.cm-content[contenteditable="true"]');
      editor?.focus({ preventScroll: true });
      if (editor && focusedElementIn(root) === editor) return;
    }
    const selected = root.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    (selected ?? root).focus({ preventScroll: true });
  }, [mode]);
  // The preview runs in another process. Its shortcut arrives as a menu
  // command for the whole window, so only the focused frame should respond.
  useEffect(() => {
    if (mode !== "preview") return;
    return window.dohcDesktop?.onMenuCommand?.((command) => {
      if (command !== "toggle-markdown-source") return;
      const active = focusedElementIn(view.current);
      if (
        active instanceof HTMLIFrameElement &&
        view.current?.contains(active) &&
        !covered(view.current)
      )
        switchWithShortcut("source");
    });
  }, [mode]);
  // The first answer decides; a refresh never stops a preview already shown.
  const [decided, setDecided] = useState(false);
  const waiting = !decided && mode === "preview" && chosen === null && appLookup === "pending";
  useEffect(() => {
    if (!waiting) setDecided(true);
  }, [waiting]);
  // Handle the local shortcut before the editor comments out a line.
  return (
    <div
      ref={view}
      tabIndex={-1}
      role="group"
      aria-label={fileDisplayName(text.path)}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={(event) => {
        if (
          event.repeat ||
          event.nativeEvent.isComposing ||
          !matchesShortcut(event, "toggle-markdown-source", window.dohcDesktop?.platform) ||
          covered(event.currentTarget)
        )
          return;
        event.preventDefault();
        switchWithShortcut(mode === "source" ? "preview" : "source");
      }}
    >
      <TextEditorView
        {...text}
        controls={
          <ViewModes
            testId="html-mode-toggle"
            label="Show as"
            value={mode}
            options={HTML_MODES}
            onChange={setChosen}
          />
        }
        renderPreview={(draft) =>
          waiting ? (
            <PendingState layout="panel" label="Loading…" />
          ) : mode === "preview" ? (
            <SandboxedVisualFrame
              html={draft}
              workspaceId={text.workspaceId}
              title={fileDisplayName(text.path)}
              mode="full"
              autoRun={!receivedShare && appLookup === "known"}
              onOpenExternally={onOpenExternally}
            />
          ) : null
        }
      />
    </div>
  );
}
