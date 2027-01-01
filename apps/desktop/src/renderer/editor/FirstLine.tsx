import type { Node } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/react";
import { useEditorState } from "@tiptap/react";
import { createContext, useContext, useEffect } from "react";
import { leafText } from "./clipboardText";

const MOST = 80;

/** Hears the first words of the note inside, as they change. An empty note has none. */
export const FirstLine = createContext<((line: string) => void) | null>(null);

function firstLine(doc: Node): string {
  let line = "";
  doc.descendants((node) => {
    if (!line && node.isTextblock)
      line = node.textBetween(0, node.content.size, "", leafText).replace(/\s+/g, " ").trim();
    return !line && !node.isTextblock;
  });
  const letters = Array.from(line);
  return letters.length > MOST ? letters.slice(0, MOST).join("").trimEnd() + "…" : line;
}

export function ReportFirstLine({ editor }: { editor: Editor }) {
  const report = useContext(FirstLine);
  const line = useEditorState({
    editor,
    selector: ({ editor }) => (report ? firstLine(editor.state.doc) : ""),
  });
  useEffect(() => report?.(line), [report, line]);
  return null;
}
