import { LITERAL_PUNCTUATION, literalRuns } from "@dohc/ydoc-projection/literal-punctuation";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";

// Identity follows the piece of paper, even when two paragraphs read exactly alike.
// New pieces get ids beyond the last original block.
export type Slip = {
  id: number;
  node: ProseMirrorNode;
  moved?: boolean;
};

export function pullApart(doc: ProseMirrorNode): Slip[] {
  const slips: Slip[] = [];
  doc.forEach((node, _, id) => slips.push({ id, node }));
  return slips;
}

export function moveSlip(slips: Slip[], from: number, to: number): Slip[] {
  if (from === to || !slips[from] || !slips[to]) return slips;
  const next = slips.slice();
  next.splice(from, 1);
  next.splice(to, 0, { ...slips[from]!, moved: true });
  return next;
}

// Only these blocks have a one-to-one correspondence between textarea offsets
// and document offsets. Lists, inline atoms, tables, etc. travel intact.
export function canType(node: ProseMirrorNode): boolean {
  if (node.type.name !== "paragraph" && node.type.name !== "heading") return false;
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child.isText || child.text!.includes("\r")) return false;
  }
  return true;
}

// Bound the two unchanged ends by the new caret. With repeated letters on
// either side of a mark, a greedy match alone can edit the wrong run.
function changedRange(before: string, after: string, caret: number) {
  let from = 0;
  while (from < caret && before[from] === after[from]) from++;
  let end = before.length;
  let to = after.length;
  while (to > caret && end > from && before[end - 1] === after[to - 1]) {
    end--;
    to--;
  }
  // Emoji often share the first half of a surrogate pair.
  if (from > 0 && /[\uD800-\uDBFF]/u.test(before[from - 1]!)) from--;
  if (end < before.length && /[\uDC00-\uDFFF]/u.test(before[end]!)) {
    end++;
    to++;
  }
  return { from, end, inserted: after.slice(from, to) };
}

// A keystroke only replaces the edited range. Keep surrounding marks, and
// apply the same literal punctuation marks the live editor puts on typing.
export function editSlip(slip: Slip, text: string, caret: number, nextId: number): Slip[] {
  const { node } = slip;
  const { schema } = node.type;
  const { from, end, inserted } = changedRange(node.textContent, text, caret);
  const start = node.resolve(from);
  // Replacing a word inherits the marks of the word, even after a plain space.
  const inherited = end > from ? start.nodeAfter!.marks : start.marks();
  let marks = inherited.filter((mark) => mark.type.name !== LITERAL_PUNCTUATION);
  if (end > from) {
    node.nodesBetween(from, end, (child) => {
      marks = marks.filter((mark) => mark.isInSet(child.marks));
    });
  }
  const literal = marks.some((mark) => mark.type.spec.code)
    ? null
    : schema.marks[LITERAL_PUNCTUATION];
  const lines = inserted.split("\n");
  return lines.map((line, index) => {
    const runs = literalRuns(line).map((run) =>
      schema.text(run.text, run.literal && literal ? literal.create().addToSet(marks) : marks),
    );
    let content = Fragment.fromArray(runs);
    if (!index) content = node.content.cut(0, from).append(content);
    if (index === lines.length - 1) content = content.append(node.content.cut(end));
    return index
      ? { id: nextId + index - 1, node: schema.nodes.paragraph!.create(null, content) }
      : { ...slip, node: node.copy(content) };
  });
}

export function matchesNote(doc: ProseMirrorNode, slips: Slip[]) {
  return doc.childCount === slips.length && slips.every(({ node }, i) => node.eq(doc.child(i)));
}

// The pieces nobody moved are still in order. Walk backwards between them,
// replacing just the gaps where something left or arrived. In particular a
// move across a long passage doesn't delete and reinsert that passage in Yjs.
export function gather(state: EditorState, slips: Slip[]) {
  const { doc, tr } = state;
  const offsets: number[] = [];
  doc.forEach((_, pos) => offsets.push(pos));
  offsets.push(doc.content.size);
  let oldEnd = doc.childCount;
  let newEnd = slips.length;
  for (let i = slips.length - 1; i >= -1; i--) {
    const piece = slips[i];
    if (piece && (piece.moved || piece.id >= doc.childCount)) continue;
    const id = piece?.id ?? -1;
    if (oldEnd > id + 1 || newEnd > i + 1) {
      const gap = slips.slice(i + 1, newEnd).map(({ node }) => node);
      if (gap.length !== oldEnd - id - 1 || gap.some((node, j) => !node.eq(doc.child(id + 1 + j))))
        tr.replaceWith(offsets[id + 1]!, offsets[oldEnd]!, gap);
    }
    if (piece && !piece.node.eq(doc.child(id)))
      tr.replaceWith(offsets[id]!, offsets[id + 1]!, piece.node);
    oldEnd = id;
    newEnd = i;
  }
  return tr.setMeta("preventAutolink", true);
}
