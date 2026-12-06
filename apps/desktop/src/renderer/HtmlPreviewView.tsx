import { Code, Eye } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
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

// An .html file shows as its page or its source. An app's entry opens on its
// source, beside Run app. A file someone shared waits for Run preview.
export function HtmlPreviewView(
  props: ComponentProps<typeof TextEditorView> & {
    inApp?: boolean;
    receivedShare?: boolean;
    registerSourceToggle?: (toggle: (() => void) | null) => void;
    onOpenExternally?: () => void;
  },
) {
  const { inApp, receivedShare, registerSourceToggle, onOpenExternally, ...text } = props;
  const [chosen, setChosen] = useState<HtmlMode>(inApp ? "source" : "preview");
  // A search hit lands on its line, which only the source shows.
  const mode = text.scrollLine === undefined ? chosen : "source";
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
            onRunApp={text.onRun}
          />
        ) : null
      }
    />
  );
}
