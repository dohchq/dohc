import { Code, Eye } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { extensionOf } from "./path";
import { SandboxedVisualFrame } from "./SandboxedVisualFrame";
import { TextEditorView } from "./TextEditorView";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl";

type HtmlMode = "preview" | "source";
const HTML_MODES: ReadonlyArray<SegmentedOption<HtmlMode>> = [
  { value: "preview", label: "Preview", icon: Eye },
  { value: "source", label: "Source", icon: Code },
];

export const isHtmlPath = (path: string) => ["html", "htm"].includes(extensionOf(path));

// An .html file shows as its page or its source. A file in an app's folder
// opens on its source; its entry sits beside Run app. A file someone shared
// waits for Run preview.
export function HtmlPreviewView(
  props: ComponentProps<typeof TextEditorView> & {
    inApp?: boolean;
    receivedShare?: boolean;
    registerSourceToggle?: (toggle: (() => void) | null) => void;
    onOpenExternally?: () => void;
    // false in an editor group that is not active.
    autoFocus?: boolean;
  },
) {
  const { inApp, receivedShare, registerSourceToggle, onOpenExternally, autoFocus, ...text } =
    props;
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
  // The active group's view takes Ctrl+/ before the source editor, whose own
  // Ctrl+/ would comment out a line.
  useEffect(() => {
    if (autoFocus === false) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.repeat ||
        !matchesShortcut(event, "toggle-markdown-source", window.dohcDesktop?.platform)
      )
        return;
      event.preventDefault();
      toggle.current();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [autoFocus]);
  return (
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
        mode === "preview" ? (
          <SandboxedVisualFrame
            html={draft}
            workspaceId={text.workspaceId}
            title={fileDisplayName(text.path)}
            mode="full"
            autoRun={!receivedShare}
            onOpenExternally={onOpenExternally}
          />
        ) : null
      }
    />
  );
}
