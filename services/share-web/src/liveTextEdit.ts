import type * as Y from "yjs";
import { getDohcProseMirrorSchema } from "@dohc/ydoc-projection";
import { createBodyReader, positionOf } from "@dohc/ydoc-projection/body-sequence-reading";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  readsBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  LONE_HALF,
  readBody,
  replaceLetters,
  storedMarkAttrs,
  writeBody,
} from "@dohc/ydoc-projection/body-sequence-writer";
import { LITERAL_PUNCTUATION, literalRuns } from "@dohc/ydoc-projection/literal-punctuation";

const NOT_ONCE =
  "The text must occur exactly once in a single text block. Read the live document before retrying.";
const OLD_FORMAT =
  "This file uses an old note format, which dohc can't edit live. It is rebuilt the next time its owner opens it in dohc.";
const CROSSES = "The match crosses formatting boundaries. Replace text within one formatting run.";

/** Match one text run before mutating; unrelated CRDT nodes and marks stay intact. */
export function replaceLiveText(doc: Y.Doc, find: string, replacement: string): void {
  if (!find || find === replacement) throw new Error("Supply different, nonempty text to replace.");
  if (!readsBodySequence(doc)) throw new Error(OLD_FORMAT);
  if (LONE_HALF.test(find) || LONE_HALF.test(replacement))
    throw new Error("Neither text may hold half of a surrogate pair.");
  const schema = getDohcProseMirrorSchema();
  const items = new Set<number>();
  let next = 0;
  for (const part of doc.getText(BODY_SEQUENCE_FIELD).toDelta() as { insert: unknown }[]) {
    if (typeof part.insert !== "string") items.add(next);
    next += typeof part.insert === "string" ? part.insert.length : 1;
  }
  const holdsItem = (index: number) =>
    Array.from({ length: find.length }, (_, unit) => items.has(index + unit)).includes(true);
  const matches: { at: number; offset: number; index: number }[] = [];
  readBody(schema, doc).forEach((line, at) => {
    for (
      let offset = line.text.indexOf(find);
      offset >= 0;
      offset = line.text.indexOf(find, offset + 1)
    )
      if (!holdsItem(line.start + offset)) matches.push({ at, offset, index: line.start + offset });
  });
  if (matches.length !== 1) throw new Error(NOT_ONCE);
  const { at, offset, index } = matches[0]!;
  const reading = createBodyReader(
    schema,
    doc.getText(BODY_SEQUENCE_FIELD),
    doc.getMap(BODY_CONTAINERS_FIELD),
  ).reading();
  const pos = positionOf(reading, index);
  const last = find.length - 1;
  if (pos < 0 || positionOf(reading, index + last) !== pos + last) throw new Error(CROSSES);
  // The match may cross where punctuation typed as text starts or ends, but no other formatting.
  const literal = schema.marks[LITERAL_PUNCTUATION]!;
  let real: typeof reading.doc.marks | undefined;
  reading.doc.nodesBetween(pos, pos + find.length, (node) => {
    if (!node.isInline) return true;
    const marks = node.isText ? literal.removeFromSet(node.marks) : null;
    const differs = (seen: typeof marks & {}) =>
      seen.length !== marks!.length || seen.some((mark, at) => !mark.eq(marks![at]!));
    if (!marks || (real && differs(real))) throw new Error(CROSSES);
    real = marks;
    return false;
  });
  const marks = Object.fromEntries(
    real!.map((mark) => [mark.type.name, storedMarkAttrs(mark.type.name, mark.attrs)]),
  );
  const parent = reading.doc.resolve(pos).parent;
  const marksLiteral =
    parent.type.allowsMarkType(literal) && !real!.some((mark) => mark.type.spec.code);
  const runs = literalRuns(replacement).map((run) => ({
    letters: run.text,
    marks: run.literal && marksLiteral ? { ...marks, [LITERAL_PUNCTUATION]: {} } : marks,
  }));
  const change = replaceLetters(schema, doc, at, offset, find.length, runs);
  if (!change) throw new Error(NOT_ONCE);
  writeBody(doc, change, null);
}
