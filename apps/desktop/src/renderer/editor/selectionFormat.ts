import { TextSelection, type EditorState, type Selection } from "@tiptap/pm/state";
import { outlineState } from "@dohc/ydoc-projection/outline-editing";
import { LITERAL_PUNCTUATION } from "@dohc/ydoc-projection/literal-punctuation";
import { turnIntoIdAt, type BlockMenuTurnIntoId } from "./blockControls";
import { isCodeBlock } from "./pmHelpers";

// The selection toolbar shows only for a non-empty text selection outside a
// code block (cross-boundary selections that reach into prose still show it).
export function hasFormattableSelection(selection: Selection): selection is TextSelection {
  if (!(selection instanceof TextSelection) || selection.empty) return false;
  return !(isCodeBlock(selection.$from.parent) && isCodeBlock(selection.$to.parent));
}

const FORMAT_MARKS = [
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "highlight",
  "link",
] as const;
type FormatMark = (typeof FORMAT_MARKS)[number];

export type SelectionFormat = {
  block: BlockMenuTurnIntoId;
  canRewrite: boolean;
  outline: ReturnType<typeof outlineState>;
} & Record<FormatMark, boolean>;

export const NO_SELECTION_FORMAT: SelectionFormat = Object.freeze({
  block: "paragraph",
  canRewrite: false,
  outline: null,
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  code: false,
  highlight: false,
  link: false,
});

/**
 * The block and marks under the selection, for the selection toolbar.
 *
 * The toolbar reads this on every transaction, typing and remote edits
 * included, whether or not it shows. So it returns a constant without a
 * selection, and with one it visits only the selected blocks, once for all
 * marks. `editor.isActive` walks the document from its start, once per mark.
 *
 * A mark is active as in TipTap's `isMarkActive`: it covers every selected
 * character that can carry it, where text under a mark that excludes it
 * (inline code) counts once the mark covers any text.
 */
export function selectionFormat(state: EditorState): SelectionFormat {
  const { selection, schema, doc } = state;
  if (!hasFormattableSelection(selection)) return NO_SELECTION_FORMAT;
  const { $from, from, to } = selection;
  let canRewrite = $from.parent.type === schema.nodes.paragraph && $from.sameParent(selection.$to);
  const types = FORMAT_MARKS.map((name) => schema.marks[name]);
  const selected = types.map(() => 0);
  const matched = types.map(() => 0);
  const excluded = types.map(() => 0);

  let blockStart = $from.before(1);
  for (let index = $from.index(0); index < doc.childCount && blockStart < to; index += 1) {
    const block = doc.child(index);
    const contentStart = blockStart + 1;
    block.nodesBetween(
      Math.max(0, from - contentStart),
      Math.min(block.content.size, to - contentStart),
      (node, pos, parent) => {
        if (canRewrite && node.isInline) {
          canRewrite =
            node.isText && node.marks.every((mark) => mark.type.name === LITERAL_PUNCTUATION);
        }
        if (!node.isText && node.marks.length === 0) return;
        const range = Math.min(to, pos + node.nodeSize) - Math.max(from, pos);
        types.forEach((type, i) => {
          if (!type || !parent?.type.allowsMarkType(type)) return;
          selected[i] += range;
          if (node.marks.some((mark) => mark.type === type)) matched[i] += range;
          else if (node.marks.some((mark) => mark.type.excludes(type))) excluded[i] += range;
        });
      },
      contentStart,
    );
    blockStart += block.nodeSize;
  }

  const format: SelectionFormat = {
    ...NO_SELECTION_FORMAT,
    block: turnIntoIdAt($from),
    canRewrite,
    outline: outlineState(state),
  };
  FORMAT_MARKS.forEach((name, i) => {
    format[name] = matched[i]! > 0 && matched[i]! + excluded[i]! >= selected[i]!;
  });
  return format;
}
