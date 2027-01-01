import type { Node } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/react";
import { useEditorState } from "@tiptap/react";
import { createContext, useContext, useEffect } from "react";
import { leafText } from "./clipboardText";

const MOST = 80;

/** Hears a note's own title and its first line, as they change. Both are empty once it closes. */
export const NoteName = createContext<((part: "title" | "line", text: string) => void) | null>(
  null,
);

export function useReportNoteName(part: "title" | "line", text: string) {
  const report = useContext(NoteName);
  useEffect(() => report?.(part, text), [report, part, text]);
  useEffect(() => () => report?.(part, ""), [report, part]);
}

// This runs on every keystroke, so it reads no further than a title needs.
function firstLine(node: Node): string {
  let text = "";
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!node.isTextblock) {
      const line = firstLine(child);
      if (line) return line;
      continue;
    }
    text = (text + (child.text?.slice(0, 4 * MOST) ?? leafText(child))).trimStart();
    if (text.length > 2 * MOST || text.includes("\n")) break;
  }
  const letters = Array.from(text.split("\n", 1)[0]!.replace(/\s+/g, " ").trim());
  return letters.length > MOST ? letters.slice(0, MOST).join("").trimEnd() + "…" : letters.join("");
}

export function ReportFirstLine({ editor }: { editor: Editor }) {
  const heard = useContext(NoteName) !== null;
  useReportNoteName(
    "line",
    useEditorState({
      editor,
      selector: ({ editor }) => (heard ? firstLine(editor.state.doc) : ""),
    }),
  );
  return null;
}
