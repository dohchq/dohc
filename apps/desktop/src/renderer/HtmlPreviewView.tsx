import { Code, Eye } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { hasBlockingModal } from "./modalFocus";
import { SandboxedVisualFrame } from "./SandboxedVisualFrame";
import { TextEditorView } from "./TextEditorView";
import { PendingState } from "./ui/PendingState";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl";

// Whether the workspace's latest files are known to be in an app or not:
// pending while their list is on its way, unknown when it failed or cannot
// be read.
export type AppLookup = "known" | "pending" | "unknown";

type HtmlMode = "preview" | "source";
const HTML_MODES: ReadonlyArray<SegmentedOption<HtmlMode>> = [
  { value: "preview", label: "Preview", icon: Eye },
  { value: "source", label: "Source", icon: Code },
];

// An .html file shows as its page or its source. A file in an app's folder
// opens on its source; its entry sits beside Run app. A file someone shared
// waits for Run preview.
export function HtmlPreviewView(
  props: ComponentProps<typeof TextEditorView> & {
    inApp?: boolean;
    // Unless known, the preview waits while the app list is on its way, and
    // waits for Run preview when it cannot come. Known by default.
    appLookup?: AppLookup;
    receivedShare?: boolean;
    registerSourceToggle?: (toggle: (() => void) | null) => void;
    onOpenExternally?: () => void;
  },
) {
  const {
    inApp,
    appLookup = "known",
    receivedShare,
    registerSourceToggle,
    onOpenExternally,
    ...text
  } = props;
  // An app's file opens on its source until a person picks; the app list can
  // arrive after the file opens.
  const [chosen, setChosen] = useState<HtmlMode | null>(null);
  // A search hit lands on its line, which only the source shows.
  const mode =
    text.scrollLine === undefined ? (chosen ?? (inApp ? "source" : "preview")) : "source";
  useEffect(() => {
    if (text.scrollLine !== undefined) setChosen("source");
  }, [text.scrollLine]);
  const toggle = useRef(() => {});
  toggle.current = () => setChosen(mode === "source" ? "preview" : "source");
  useEffect(() => {
    if (!registerSourceToggle) return;
    registerSourceToggle(() => toggle.current());
    return () => registerSourceToggle(null);
  }, [registerSourceToggle]);
  // The first answer decides; a refresh never stops a preview already shown.
  const [decided, setDecided] = useState(false);
  const waiting = !decided && mode === "preview" && chosen === null && appLookup === "pending";
  useEffect(() => {
    if (!waiting) setDecided(true);
  }, [waiting]);
  // Focus in this view: Ctrl+/ toggles here, before the source editor's own
  // Ctrl+/ comments out a line. The shell takes it from anywhere else.
  return (
    <div
      className="contents"
      onKeyDownCapture={(event) => {
        if (
          event.repeat ||
          event.nativeEvent.isComposing ||
          !matchesShortcut(event, "toggle-markdown-source", window.dohcDesktop?.platform) ||
          hasBlockingModal()
        )
          return;
        event.preventDefault();
        toggle.current();
      }}
    >
      <TextEditorView
        {...text}
        controls={
          <SegmentedControl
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
              autoRun={!receivedShare && appLookup !== "unknown"}
              onOpenExternally={onOpenExternally}
            />
          ) : null
        }
      />
    </div>
  );
}
