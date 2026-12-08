// Marks each `*`, `_`, backtick, or backslash a person types or pastes as plain text, so the
// writers keep it text. Text a note already holds, a file's reload, a peer's change, and an undo
// or redo stay as they are.
import {
  Fragment,
  Slice,
  type Mark,
  type MarkType,
  type NodeType,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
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

// Whether a change is one a person typed just now: typing, an input rule and its undo, or find and
// replace. A paste is marked as it is read, before it goes in.
function typed(transaction: Transaction): boolean {
  if (!transaction.docChanged || isBodySequenceChange(transaction)) return false;
  if (["preventUpdate", "history$", "y-sync$"].some((name) => transaction.getMeta(name)))
    return false;
  const event = transaction.getMeta("uiEvent");
  return event !== "paste" && event !== "drop";
}

// Whether a step puts in a whole block, as a command does that moves or rebuilds text the note
// held. Typing puts in text, at most splitting the block it is in.
function putsBlock(step: unknown): boolean {
  const slice = (step as { slice?: Slice }).slice;
  let block = false;
  slice?.content.forEach((node, _offset, index) => {
    const open =
      (index === 0 && slice.openStart > 0) ||
      (index === slice.content.childCount - 1 && slice.openEnd > 0);
    block ||= node.isBlock && !open;
  });
  return block;
}

// The text each change inserted, as positions after `later` too.
function inserted(transaction: Transaction, later: Mapping): Range[] {
  const ranges: Range[] = [];
  const { maps } = transaction.mapping;
  maps.forEach((map, index) => {
    if (putsBlock(transaction.steps[index])) return;
    const after = new Mapping(maps.slice(index + 1));
    after.appendMapping(later);
    map.forEach((_from, _to, start, end) => {
      const range = [after.map(start, 1), after.map(end, -1)] as const;
      if (range[0] < range[1]) ranges.push(range);
    });
  });
  return ranges;
}

const skip = (type: NodeType, marks: readonly Mark[]) =>
  !!type.spec.code || marks.some((mark) => mark.type.spec.code);

function marking(transaction: Transaction, type: MarkType, ranges: readonly Range[]) {
  const { doc } = transaction;
  for (const [from, to] of ranges)
    doc.nodesBetween(from, to, (node, pos, parent) => {
      if (!node.isText) return !skip(node.type, []);
      if (
        !parent?.type.allowsMarkType(type) ||
        skip(parent.type, node.marks) ||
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

/** Marks the punctuation between `from` and `to` as typed text, for text a person typed elsewhere. */
export function markTypedPunctuation(transaction: Transaction, from: number, to: number) {
  const type = transaction.doc.type.schema.marks[LITERAL_PUNCTUATION];
  return type ? marking(transaction, type, [[from, to]]) : transaction;
}

// `fragment` with each punctuation character in its text marked, where `parent` holds the text.
function markedFragment(fragment: Fragment, parent: NodeType, type: MarkType): Fragment {
  const nodes: ProseMirrorNode[] = [];
  fragment.forEach((node) => {
    if (!node.isText) {
      nodes.push(
        skip(node.type, []) ? node : node.copy(markedFragment(node.content, node.type, type)),
      );
      return;
    }
    if (!parent.allowsMarkType(type) || skip(parent, node.marks) || type.isInSet(node.marks)) {
      nodes.push(node);
      return;
    }
    for (const run of literalRuns(node.text!))
      nodes.push(
        node.type.schema.text(
          run.text,
          run.literal ? type.create().addToSet(node.marks) : node.marks,
        ),
      );
  });
  return Fragment.fromArray(nodes);
}

// Marks the punctuation in a slice pasted as plain text, for the place the paste goes. Text a
// paste puts in inline code carries the code mark, so each text node is checked on its own.
function markPastedPunctuation(slice: Slice, view: EditorView): Slice {
  const type = view.state.schema.marks[LITERAL_PUNCTUATION];
  const { $from } = view.state.selection;
  if (!type || skip($from.parent.type, [])) return slice;
  const content = markedFragment(slice.content, $from.parent.type, type);
  return new Slice(content, slice.openStart, slice.openEnd);
}

/** The plugin that marks punctuation a person types as literal punctuation. */
export function literalPunctuationPlugin(): Plugin<readonly Range[]> {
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
        if (transaction.getMeta("composition") === undefined || !typed(transaction)) return kept;
        return [...kept, ...inserted(transaction, new Mapping())];
      },
    },
    props: {
      // `plain` covers a paste with no HTML and Paste as Plain Text. Marking the slice reaches
      // every paste handler, a table's included.
      transformPasted(slice, view, plain) {
        return plain ? markPastedPunctuation(slice, view) : slice;
      },
    },
    appendTransaction(transactions, _old, state) {
      const type = state.schema.marks[LITERAL_PUNCTUATION];
      if (!type) return null;
      const ranges = transactions.flatMap((transaction, index) =>
        transaction.getMeta("composition") === undefined && typed(transaction)
          ? inserted(
              transaction,
              new Mapping(transactions.slice(index + 1).flatMap((each) => each.mapping.maps)),
            )
          : [],
      );
      const transaction = marking(state.tr, type, ranges);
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
        view.dispatch(marking(view.state.tr, type, composing).setMeta(key, true));
      },
    }),
  });
}
