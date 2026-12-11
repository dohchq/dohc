import { serializeRichdocBody } from "@dohc/ydoc-projection";
import { escapeHighlightMarkdown } from "@dohc/ydoc-projection/markdown-extensions";
import { Fragment, type Node as ProseMirrorNode, type Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);

// What a copy puts on the clipboard as plain text, which is what lands in
// Mail, Slack or a terminal. Text from inside one paragraph or heading is
// that text. A copy that holds blocks is their Markdown, so paragraphs keep
// one blank line between them and list items keep their markers. Items copied
// from one list are written in that list.
export function clipboardText(slice: Slice, view: EditorView): string {
  const { content } = slice;
  const plain = () => content.textBetween(0, content.size, "\n\n", leafText);
  if (content.childCount === 1 && content.firstChild!.isTextblock) return plain();
  const { $from, $to } = view.state.selection;
  const parent = $from.node($from.sharedDepth($to.pos));
  const blocks = LISTS.has(parent.type.name) ? Fragment.from(parent.copy(content)) : content;
  try {
    const doc = view.state.schema.topNodeType.createChecked(null, blocks);
    return serializeRichdocBody(escapeHighlightMarkdown(doc.toJSON())).replace(/\n+$/u, "");
  } catch {
    return plain();
  }
}

function leafText(node: ProseMirrorNode): string {
  return node.type.name === "hardBreak" ? "\n" : (node.type.spec.leafText?.(node) ?? "");
}
