import { serializeRichdocBody } from "@dohc/ydoc-projection";
import { escapeHighlightMarkdown } from "@dohc/ydoc-projection/markdown-extensions";
import type { Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

// What a copy puts on the clipboard as plain text, which is what lands in
// Mail, Slack or a terminal. Text from inside one paragraph or heading, even
// one in a list, quote or table, is that text. A copy that holds blocks is
// their Markdown, so paragraphs keep one blank line between them and list
// items keep their markers.
export function clipboardText(slice: Slice, view: EditorView): string {
  const { content } = slice;
  const plain = () => content.textBetween(0, content.size, "\n\n", leafText);
  const { $from, $to } = view.state.selection;
  if ($from.sameParent($to) && $from.parent.isTextblock) return plain();
  try {
    const doc = view.state.schema.topNodeType.createChecked(null, content);
    return serializeRichdocBody(escapeHighlightMarkdown(doc.toJSON())).replace(/\n+$/u, "");
  } catch {
    return plain();
  }
}

export function leafText(node: ProseMirrorNode): string {
  if (node.type.name === "hardBreak") return "\n";
  if (node.type.name === "wikilink") return node.attrs.label || node.attrs.target;
  return node.type.spec.leafText?.(node) ?? "";
}
