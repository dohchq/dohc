// Marks each `*`, `_`, backtick, or backslash a person types or pastes as plain text, so the
// writers keep it text. Text a note already holds, a file's reload, a peer's change, and an undo
// or redo stay as they are.
import type { Mark, MarkType, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { isBodySequenceChange } from "./bodySequenceEditor.js";
import { LITERAL_PUNCTUATION } from "./dohc-markdown-extensions.js";

export { LITERAL_PUNCTUATION };

/** Removes the selection's formatting, keeping the record of punctuation typed as text. */
export function clearFormatting(transaction: Transaction): true {
  for (const { $from, $to } of transaction.selection.ranges)
    for (const type of Object.values(transaction.doc.type.schema.marks))
      if (type.name !== LITERAL_PUNCTUATION) transaction.removeMark($from.pos, $to.pos, type);
  return true;
}

const PUNCTUATION = /[*_`\\]/gu;

/** `text` split into runs, each punctuation character the mark records on its own. */
export function literalRuns(text: string): { text: string; literal: boolean }[] {
  const runs: { text: string; literal: boolean }[] = [];
  let at = 0;
  for (const match of text.matchAll(PUNCTUATION)) {
    if (match.index > at) runs.push({ text: text.slice(at, match.index), literal: false });
    runs.push({ text: match[0], literal: true });
    at = match.index + 1;
  }
  if (at < text.length) runs.push({ text: text.slice(at), literal: false });
  return runs;
}

type Range = readonly [number, number];
const key = new PluginKey<readonly Range[]>("dohcLiteralPunctuation");

// Whether a change is one a person made just now: typing, an input rule and its undo, find and
// replace, or a paste of plain text.
function typed(transaction: Transaction, plainPaste: boolean): boolean {
  if (!transaction.docChanged || isBodySequenceChange(transaction)) return false;
  if (["preventUpdate", "history$", "y-sync$"].some((name) => transaction.getMeta(name)))
    return false;
  const event = transaction.getMeta("uiEvent");
  return event === "paste" ? plainPaste : event !== "drop";
}

// The text each change inserted, as positions after `later` too.
function inserted(transaction: Transaction, later: Mapping): Range[] {
  const ranges: Range[] = [];
  const { maps } = transaction.mapping;
  maps.forEach((map, index) => {
    const after = new Mapping(maps.slice(index + 1));
    after.appendMapping(later);
    map.forEach((_from, _to, start, end) => {
      const range = [after.map(start, 1), after.map(end, -1)] as const;
      if (range[0] < range[1]) ranges.push(range);
    });
  });
  return ranges;
}

function marking(state: EditorState, type: MarkType, ranges: readonly Range[]) {
  const transaction = state.tr;
  const skip = (node: ProseMirrorNode, marks: readonly Mark[]) =>
    !!node.type.spec.code || marks.some((mark) => mark.type.spec.code);
  for (const [from, to] of ranges)
    state.doc.nodesBetween(from, to, (node, pos, parent) => {
      if (!node.isText) return !skip(node, []);
      if (
        !parent?.type.allowsMarkType(type) ||
        skip(parent, node.marks) ||
        type.isInSet(node.marks)
      )
        return false;
      for (const match of node.text!.matchAll(PUNCTUATION)) {
        const at = pos + match.index;
        if (at >= from && at < to) transaction.addMark(at, at + 1, type.create());
      }
      return false;
    });
  return transaction;
}

/** The plugin that marks punctuation a person types as literal punctuation. */
export function literalPunctuationPlugin(): Plugin<readonly Range[]> {
  let plainPaste = false;
  return new Plugin<readonly Range[]>({
    key,
    // Text still composing is marked once the composition ends, so the input method keeps it.
    state: {
      init: () => [],
      apply(transaction, composing) {
        if (transaction.getMeta(key)) return [];
        const kept = composing
          .map(([from, to]): Range => [
            transaction.mapping.map(from, 1),
            transaction.mapping.map(to, -1),
          ])
          .filter(([from, to]) => from < to);
        if (transaction.getMeta("composition") === undefined || !typed(transaction, false))
          return kept;
        return [...kept, ...inserted(transaction, new Mapping())];
      },
    },
    props: {
      handlePaste(_view, event) {
        plainPaste = !event.clipboardData?.getData("text/html");
        return false;
      },
    },
    appendTransaction(transactions, _old, state) {
      const type = state.schema.marks[LITERAL_PUNCTUATION];
      const paste = plainPaste;
      plainPaste = false;
      if (!type) return null;
      const ranges = transactions.flatMap((transaction, index) =>
        transaction.getMeta("composition") === undefined && typed(transaction, paste)
          ? inserted(
              transaction,
              new Mapping(transactions.slice(index + 1).flatMap((each) => each.mapping.maps)),
            )
          : [],
      );
      const transaction = marking(state, type, ranges);
      // The mark is not inclusive, so the next character typed starts without it.
      if (state.storedMarks && type.isInSet(state.storedMarks))
        transaction.setStoredMarks(type.removeFromSet(state.storedMarks));
      if (!transaction.docChanged && !transaction.storedMarksSet) return null;
      if (transactions.every((each) => each.getMeta("addToHistory") === false))
        transaction.setMeta("addToHistory", false);
      return transaction;
    },
    view: () => ({
      update(view) {
        const composing = key.getState(view.state) ?? [];
        const type = view.state.schema.marks[LITERAL_PUNCTUATION];
        if (view.composing || composing.length === 0 || !type) return;
        view.dispatch(marking(view.state, type, composing).setMeta(key, true));
      },
    }),
  });
}
