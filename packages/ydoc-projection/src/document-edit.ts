import { Fragment, Mark, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ReplaceAroundStep, ReplaceStep, Transform, type Step } from "@tiptap/pm/transform";
import * as Y from "yjs";
import { keepsAttrs, keepsMarkup } from "./bodySequenceGrammar.js";
import { createBodyReader } from "./bodySequenceReading.js";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
  readsBodySequence,
} from "./bodySequenceStore.js";
import { LONE_HALF, splitsALetter, writeNewBody } from "./bodySequenceWriter.js";
import {
  diffEnds,
  giveBoundaries,
  howToWriteOrWhy,
  sizeLimitPast,
  writeTransaction,
  type BodyWriting,
} from "./bodySequenceWriting.js";
import { readBodySequence } from "./bodySequenceYjs.js";
import { escapeHighlightMarkdown, LITERAL_PUNCTUATION } from "./dohc-markdown-extensions.js";
import { frontmatterBlockFor } from "./frontmatter.js";
import {
  CURRENT_READING,
  getDohcProseMirrorSchema,
  getDohcYDocFrontmatter,
  markdownToYDoc,
  NoteDoesNotFitError,
  parseRichdocMarkdown,
  serializeRichdocBody,
  startsWithFrontmatter,
} from "./import-export.js";
import { writingAround } from "./linkSpelling.js";
import { bodySequenceEditRefusal } from "./liveDocumentValidation.js";

// An agent reads a live document as Markdown and edits it by replacing text in
// that Markdown. The edit reaches the Y.Doc as the smallest change to the
// blocks it touches, computed the way the editor turns a keystroke into a
// Y.Doc change. Blocks outside the edit are never parsed back from Markdown,
// so a person typing elsewhere in the document keeps their text.
//
// Each top-level block is written as Markdown on its own and the blocks are
// joined with a blank line. That keeps every block's place in the text known,
// which is what lets an edit touch only its own blocks.
//
// These functions take and return encoded Y.Doc state, so a worker can run
// them away from the thread that holds the live document.

const BLOCK_SEPARATOR = "\n\n";

const UNSAVED = "dohc can't save this edit in a live note, so nothing changed";
const SHAPE_REFUSAL = `${UNSAVED}: it would nest a block more than 64 deep, set an attribute to a value a note can't hold, or put formatting together that a note can't hold, such as a link on inline code.`;
const CHECK_REFUSAL = `${UNSAVED}: the note would be past what a live note's check reads. Ask the person to make this change in dohc.`;
const HALF_REFUSAL =
  "The edit would leave half of a character, such as half of an emoji: the text to replace " +
  "starts or ends inside one, or the replacement holds half of one. Include whole characters.";
const OUTSIDE_REFUSAL =
  "This edit would also change text outside the text to replace, such as formatting that " +
  "starts or ends inside it, or a block that reads back differently from Markdown, such as two " +
  "paragraphs in one table cell. Nothing changed. Include that text in the text to replace, or " +
  "ask the person to make this change in dohc.";
const MARKS_REFUSAL =
  "This edit changes the formatting of text outside the text to replace, such as bold or code " +
  "that starts inside it, or a link's address or title. Nothing changed. Include that text in " +
  "the text to replace: for a link, the link text.";
const STRUCTURE_REFUSAL =
  "dohc can't yet write this change to how blocks sit inside each other into a live note, such " +
  "as adding or removing a table column, editing parts of several table cells at once, or " +
  "moving a block out of a list item. Nothing changed. Change whole rows or whole blocks " +
  "instead, or ask the person to make this change in dohc.";
const UNLIKE_REFUSAL =
  "dohc couldn't write this edit into the note as asked, so nothing changed. Read the " +
  "document again and retry, or ask the person to make this change in dohc.";
const OLD_FORMAT_REFUSAL =
  "dohc can't read or edit this note here: its text is in the older note format. dohc " +
  "rebuilds it in the newer format from its file the next time the note opens in dohc.";
const limitRefusal = (limit: string) => `${UNSAVED}. ${limit} Split it into smaller edits.`;

export interface DocumentEdit {
  /** Markdown that occurs exactly once in the document. Omit it to add `replacement` at the end. */
  find?: string;
  replacement: string;
}

export interface DocumentEditOptions {
  /**
   * Someone may be typing in the document. A note's body is one sequence, which keeps what they
   * type through any edit, so this refuses nothing.
   */
  keepBlocks: boolean;
}

interface Layout {
  frontmatter: string;
  root: ProseMirrorNode;
  blocks: ProseMirrorNode[];
  /** Each block's Markdown and where it sits in the body. */
  chunks: Array<{ markdown: string; start: number; end: number }>;
  body: string;
}

type Match = { first: number; last: number; start: number; end: number };
type Unit = { pos: number; node: ProseMirrorNode; letter?: string; offset?: number; block: number };
type Kept = { p: number; s: number };

/** The document in `state` as the Markdown an edit matches against. */
export function documentMarkdown(state: Uint8Array): string {
  return withDoc(state, documentMarkdownOf);
}

/** The same, for a doc the caller owns. */
export function documentMarkdownOf(doc: Y.Doc): string {
  if (!readsBodySequence(doc)) throw new Error(OLD_FORMAT_REFUSAL);
  return savedForm(layoutOf(doc, readBodySequence(getDohcProseMirrorSchema(), doc)));
}

/** A settled Markdown file as the Markdown an edit to it would match against. */
export function settledDocumentMarkdown(markdown: string): string {
  try {
    // Read as a note's first open seeds it, so its short links read as an edit finds them.
    const doc = markdownToYDoc(markdown, CURRENT_READING);
    try {
      return documentMarkdownOf(doc);
    } finally {
      doc.destroy();
    }
  } catch (error) {
    if (error instanceof NoteDoesNotFitError) throw new Error(SHAPE_REFUSAL);
    throw error;
  }
}

// As the saved file ends: a note that isn't empty ends with one line break.
function savedForm(layout: Layout): string {
  const markdown = layout.frontmatter + layout.body.trimEnd();
  return markdown === "" || markdown.endsWith("\n") ? markdown : `${markdown}\n`;
}

/**
 * The Y.Doc update that applies `edit` to the document in `state`, or null
 * when the edit changes nothing. Throws when the edit cannot apply; the
 * message says what to do instead.
 */
export function documentEditUpdate(
  state: Uint8Array,
  edit: DocumentEdit,
  _options: DocumentEditOptions,
): Uint8Array | null {
  return withDoc(state, (doc) => {
    if (!readsBodySequence(doc)) throw new Error(OLD_FORMAT_REFUSAL);
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    const writing = {
      sequence,
      reader: createBodyReader(
        getDohcProseMirrorSchema(),
        sequence,
        doc.getMap(BODY_CONTAINERS_FIELD),
      ),
    };
    const change = planEdit(layoutOf(doc, writing.reader.reading().doc), writing, edit);
    if (!change) return null;
    let update: Uint8Array | null = null;
    const record = (next: Uint8Array): void => {
      update = update === null ? next : Y.mergeUpdates([update, next]);
    };
    doc.on("update", record);
    change();
    if (update) refuseWhatTheRoomRefuses(state, update);
    return update;
  });
}

// Frontmatter written into a body lands as blocks now and reads back as
// frontmatter from the file.
export const FRONTMATTER_REFUSAL =
  "A new document starts without frontmatter. Write its body text only.";

/**
 * The update that writes the first text into a new document. The text is
 * the body only, so frontmatter is refused.
 */
export function documentCreateUpdate(
  state: Uint8Array,
  markdown: string,
  options: DocumentEditOptions,
): Uint8Array | null {
  if (startsWithFrontmatter(markdown)) throw new Error(FRONTMATTER_REFUSAL);
  return documentEditUpdate(state, { replacement: markdown }, options);
}

function withDoc<T>(state: Uint8Array, read: (doc: Y.Doc) => T): T {
  const doc = new Y.Doc();
  try {
    declareBodySequence(doc);
    Y.applyUpdate(doc, state);
    return read(doc);
  } finally {
    doc.destroy();
  }
}

function layoutOf(doc: Y.Doc, root: ProseMirrorNode): Layout {
  const values = getDohcYDocFrontmatter(doc);
  const frontmatter = frontmatterBlockFor(values, undefined, "", "\n");
  const blocks: ProseMirrorNode[] = [];
  root.forEach((block) => {
    blocks.push(block);
  });
  const chunks: Layout["chunks"] = [];
  let body = "";
  for (const [index, block] of blocks.entries()) {
    const markdown = blockMarkdown(block, index === 0);
    if (index > 0) body += joinsMixedList(blocks[index - 1]!, block) ? "\n" : BLOCK_SEPARATOR;
    chunks.push({ markdown, start: body.length, end: body.length + markdown.length });
    body += markdown;
  }
  return { frontmatter, root, blocks, chunks, body };
}

// The halves of a tight list that mixes plain and task items read as the one
// list its file writes, without a blank line that would make it loose.
function joinsMixedList(previous: ProseMirrorNode, block: ProseMirrorNode): boolean {
  const tight = (node: ProseMirrorNode) =>
    ["bulletList", "taskList"].includes(node.type.name) && node.attrs.loose !== true;
  return tight(previous) && tight(block) && previous.type.name !== block.type.name;
}

function blockMarkdown(block: ProseMirrorNode, first: boolean): string {
  if (block.type.name === "horizontalRule") return first ? "***" : "---";
  const root = escapeHighlightMarkdown({ type: "doc", content: [block.toJSON()] });
  return serializeRichdocBody(root).replace(/\n+$/u, "");
}

function planEdit(layout: Layout, writing: BodyWriting, edit: DocumentEdit): (() => void) | null {
  const replacement = edit.replacement.replaceAll("\r\n", "\n");
  if (LONE_HALF.test(replacement)) throw new Error(HALF_REFUSAL);
  if (edit.find === undefined) {
    if (replacement.trim() === "") return null;
    // New blocks follow the last block with text, ahead of any empty
    // paragraph the person's cursor may sit in.
    let lastWithText = layout.chunks.length - 1;
    while (lastWithText >= 0 && layout.chunks[lastWithText]!.markdown === "") lastWithText -= 1;
    return blockChange(layout, writing, lastWithText + 1, lastWithText, replacement);
  }
  const find = edit.find.replaceAll("\r\n", "\n");
  const at = uniqueMatch(savedForm(layout), find) - layout.frontmatter.length;
  if (at < 0) {
    throw new Error(
      "The text is in the document's frontmatter. Document edits change the body only.",
    );
  }
  if (find === replacement) return null;
  return planBlockEdit(layout, writing, at, at + find.length, replacement);
}

function uniqueMatch(markdown: string, find: string): number {
  const first = markdown.indexOf(find);
  if (first < 0) {
    throw new Error(
      "The text to replace is not in the document. Read the document again and copy the text exactly.",
    );
  }
  let count = 1;
  for (let at = markdown.indexOf(find, first + 1); at >= 0; at = markdown.indexOf(find, at + 1)) {
    count += 1;
  }
  if (count > 1) {
    throw new Error(
      `The text to replace occurs ${count} times. Include more of the text around it so it occurs once.`,
    );
  }
  return first;
}

// Rewrites the blocks that the body range [start, end) touches, counting a
// block that only meets the range at one edge. A match in a nonempty body
// always has a block at or beside it.
function planBlockEdit(
  layout: Layout,
  writing: BodyWriting,
  start: number,
  end: number,
  replacement: string,
): () => void {
  if (splitsALetter(layout.body, start) || splitsALetter(layout.body, end))
    throw new Error(HALF_REFUSAL);
  const matched = layout.chunks.findIndex((chunk) => chunk.end >= start);
  let last = matched;
  while (last + 1 < layout.chunks.length && layout.chunks[last + 1]!.start <= end) last += 1;
  const match = { first: matched, last, start, end };
  // The halves of a tight mixed list are read again as the one list they are,
  // while the text outside the match stays guarded as before.
  const { blocks } = layout;
  let first = matched;
  while (first > 0 && joinsMixedList(blocks[first - 1]!, blocks[first]!)) first -= 1;
  while (last + 1 < blocks.length && joinsMixedList(blocks[last]!, blocks[last + 1]!)) last += 1;
  const from = Math.min(layout.chunks[first]!.start, start);
  const to = Math.max(layout.chunks[last]!.end, end);
  const markdown = layout.body.slice(from, start) + replacement + layout.body.slice(end, to);
  return blockChange(layout, writing, first, last, markdown, match);
}

// Replaces blocks first..last with the blocks `markdown` parses to; with
// last < first it inserts them before block `first`.
function blockChange(
  layout: Layout,
  writing: BodyWriting,
  first: number,
  last: number,
  markdown: string,
  match: Match = { first, last, start: -1, end: -1 },
): () => void {
  const schema = getDohcProseMirrorSchema();
  const note = [
    ...layout.chunks.slice(0, first).map((chunk) => chunk.markdown),
    markdown,
    ...layout.chunks.slice(last + 1).map((chunk) => chunk.markdown),
  ].join(BLOCK_SEPARATOR);
  const targetOf = (literalPunctuation: boolean) => {
    const replacement: ProseMirrorNode[] = [];
    if (markdown.trim() !== "") {
      const parsed = parseRichdocMarkdown(markdown, "source", note, literalPunctuation, true);
      schema.nodeFromJSON(parsed).forEach((block) => {
        replacement.push(block);
      });
    }
    const blocks = [
      ...layout.blocks.slice(0, first),
      ...replacement,
      ...layout.blocks.slice(last + 1),
    ];
    if (!replacement.every(holdsMarkup)) throw new Error(SHAPE_REFUSAL);
    return schema.topNodeType.createChecked(
      null,
      blocks.length > 0 ? blocks : [schema.nodes.paragraph!.create()],
    );
  };
  // A note holding typed punctuation reads the edit as the proof reading does, so the punctuation
  // it spells as text stays text. Today's reading is the fallback where that one would change
  // text outside the edit.
  const literal = schema.marks[LITERAL_PUNCTUATION]!;
  const typed = layout.root.rangeHasMark(0, layout.root.content.size, literal);
  const targets = typed ? [targetOf(true), targetOf(false)] : [targetOf(false)];
  return () => writeSequenceEdit(writing, layout, targets, match);
}

function writeSequenceEdit(
  writing: BodyWriting,
  layout: Layout,
  asked: ProseMirrorNode[],
  match: Match,
) {
  const before = unitsOf(layout.root);
  const [from, to] = edgesOf(layout, before, match);
  const tries = asked.map((each) => {
    const target = storedForm(each);
    const wanted = unitsOf(target);
    return { target, wanted, kept: middleOf(before, wanted, from, to) };
  });
  const { target, wanted, kept } = tries.find((each) => each.kept) ?? tries[0]!;
  if (!kept)
    throw new Error(
      columnsChanged(layout.root, target)
        ? STRUCTURE_REFUSAL
        : middleOf(before, wanted, from, to, sameLetter)
          ? MARKS_REFUSAL
          : OUTSIDE_REFUSAL,
    );
  const attempt = (each: Kept) => {
    const transform =
      stepsTo(layout.root, target, before, wanted, each, false) ??
      stepsTo(layout.root, target, before, wanted, each, true);
    return transform && { transform, kept: each };
  };
  const lines = wholeLines(before, wanted, kept, {
    p: keepOf(before, from),
    s: before.length - to,
  });
  const found = attempt(kept) ?? (lines && attempt(lines));
  if (!found) throw new Error(STRUCTURE_REFUSAL);
  const how = howToWriteOrWhy(writing, [found.transform]);
  if ("refused" in how)
    throw new Error(how.refused === "limit" ? limitRefusal(how.limit) : STRUCTURE_REFUSAL);
  const doc = writing.sequence.doc!;
  if (how.lines.length > 0) {
    doc.transact(() => giveBoundaries(writing, how.lines));
    if (!writing.reader.reading().doc.eq(layout.root)) throw new Error(UNLIKE_REFUSAL);
  }
  const wrote = doc.transact(() =>
    how.transactions.every((each) => writeTransaction(writing, each)),
  );
  const result = readBodySequence(target.type.schema, doc);
  if (!wrote || !readsAsAsked(result, target, before, wanted, found.kept))
    throw new Error(UNLIKE_REFUSAL);
}

function refuseWhatTheRoomRefuses(state: Uint8Array, update: Uint8Array): void {
  const past = sizeLimitPast(update);
  if (past) throw new Error(limitRefusal(past));
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, state);
    const refusal = bodySequenceEditRefusal(copy, update);
    if (refusal?.limit) throw new Error(limitRefusal(refusal.limit));
    if (refusal)
      throw new Error(refusal.reason === "capacity-refused" ? CHECK_REFUSAL : UNLIKE_REFUSAL);
  } finally {
    copy.destroy();
  }
}

function unlessRangeError<T>(run: () => T, otherwise: T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof RangeError) return otherwise;
    throw error;
  }
}

function storedForm(target: ProseMirrorNode): ProseMirrorNode {
  const scratch = new Y.Doc();
  try {
    writeNewBody(target.type.schema, scratch, target, (_, at) => at.toString(36));
    return readBodySequence(target.type.schema, scratch);
  } catch (error) {
    throw error instanceof RangeError ? new Error(SHAPE_REFUSAL) : error;
  } finally {
    scratch.destroy();
  }
}

// A text node contributes one unit per UTF-16 code unit, but all of them share
// the node and block. Store just the first position and compute the rest on demand.
type Units = ReturnType<typeof unitsOf>;

function unitsOf(root: ProseMirrorNode) {
  const runs: (Unit & { start: number })[] = [];
  let length = 0;
  const visit = (node: ProseMirrorNode, pos: number, block: number) => {
    if (node.isBlock && !node.isTextblock && !node.isLeaf) return;
    runs.push({ pos, node, block, start: length });
    length += node.text?.length ?? 1;
  };
  root.forEach((top, offset, block) => {
    visit(top, offset, block);
    top.descendants((node, pos) => visit(node, offset + 1 + pos, block));
  });

  // Walk adjacent runs during prefix and suffix scans. Only random probes
  // need a binary search.
  let current = 0;
  const at = (index: number): Unit | undefined => {
    if (index < 0 || index >= length) return;
    const from = runs[current]!.start;
    const to = runs[current + 1]?.start ?? length;
    if (index === to) current += 1;
    else if (index === from - 1) current -= 1;
    else if (index < from || index >= to) {
      let low = 0;
      let high = runs.length;
      while (low + 1 < high) {
        const mid = (low + high) >> 1;
        if (runs[mid]!.start <= index) low = mid;
        else high = mid;
      }
      current = low;
    }
    const run = runs[current]!;
    const { pos, node, block, start } = run;
    if (!node.isText) return run;
    const offset = index - start;
    return { pos: pos + offset, node, block, offset, letter: node.text![offset]! };
  };
  return { runs, length, at };
}

const isLine = (units: Units, at: number) => at >= units.length || units.at(at)!.node.isBlock;

const after = (unit: Unit) =>
  unit.letter !== undefined || unit.node.isTextblock ? unit.pos + 1 : unit.pos + unit.node.nodeSize;

// Literal punctuation and a link's short spelling are how a file spelled text, not formatting,
// and an edit's Markdown reads without them.
const shown = (mark: Mark) =>
  mark.attrs.spelling ? mark.type.create({ ...mark.attrs, spelling: null }) : mark;

const shownMarks = (marks: readonly Mark[]) =>
  marks.filter((mark) => mark.type.name !== LITERAL_PUNCTUATION).map(shown);

function withoutLiteral(doc: ProseMirrorNode) {
  const transform = new Transform(doc).removeMark(
    0,
    doc.content.size,
    doc.type.schema.marks[LITERAL_PUNCTUATION],
  );
  transform.doc.descendants((node, pos) => {
    for (const mark of node.marks)
      if (mark.attrs.spelling) transform.addMark(pos, pos + node.nodeSize, shown(mark));
  });
  return transform.doc;
}

function same(one: Unit, other: Unit): boolean {
  if (one.letter !== undefined)
    return (
      one.letter === other.letter &&
      (one.node.marks === other.node.marks ||
        Mark.sameSet(shownMarks(one.node.marks), shownMarks(other.node.marks)))
    );
  if (one.node.isBlock && other.node.isBlock)
    return (one.node.isTextblock && other.node.isTextblock) || one.node.eq(other.node);
  return other.letter === undefined && !other.node.isBlock && one.node.eq(other.node);
}

const sameLetter = (one: Unit, other: Unit) =>
  one.letter === undefined ? same(one, other) : one.letter === other.letter;

function edgesOf(layout: Layout, units: Units, match: Match): [number, number] {
  const base = (block: number) =>
    units.runs.find((run) => run.block >= block)?.start ?? units.length;
  if (match.start < 0) return [base(match.first), base(match.first)];
  // The writer's own stand-ins sit at the start of the private-use area.
  let code = 0xe100;
  while (layout.body.includes(String.fromCharCode(code))) code += 1;
  const marker = String.fromCharCode(code);
  const { schema } = layout.root.type;
  const probed = (
    unit: Unit,
    from: number,
    to: number,
    put: ProseMirrorNode,
    slash = false,
    replaced = "",
  ) => {
    const { start } = layout.chunks[unit.block]!;
    const root = unlessRangeError(
      () => layout.root.replace(from, to, new Slice(Fragment.from(put), 0, 0)),
      null,
    );
    const markdown = root
      ? writingAround(
          marker,
          () => blockMarkdown(root.child(unit.block), unit.block === 0),
          replaced,
        )
      : "";
    const at = markdown.indexOf(marker);
    if (at < 0 || at !== markdown.lastIndexOf(marker)) return -1;
    const before = markdown.slice(0, at);
    const written = layout.body.slice(start, start + at + 1);
    // A slash is doubled before punctuation but not before the marker, so after a slash, one
    // written once may stand for the two the note has.
    if (slash && before.endsWith("\\") && `${before}\\` === written) return start + at + 1;
    return before === written.slice(0, at) ? start + at : -1;
  };
  const contentOf = (unit: Unit) => probed(unit, unit.pos + 1, unit.pos + 1, schema.text(marker));
  const startOf = (at: number): number => {
    const unit = units.at(at)!;
    if (unit.node.isTextblock) {
      const content = contentOf(unit);
      if (content >= 0) return content;
      return units.at(at + 1)?.block === unit.block
        ? startOf(at + 1)
        : layout.chunks[unit.block]!.end;
    }
    const end = unit.pos + (unit.letter === undefined ? unit.node.nodeSize : 1);
    const text = schema.text(marker, unit.node.isBlock ? [] : unit.node.marks);
    const put = unit.node.isBlock ? schema.nodes.paragraph!.create(null, text) : text;
    // Code writes each slash as it is.
    const previous = units.at(at - 1);
    const slash =
      previous?.block === unit.block &&
      previous.letter === "\\" &&
      !previous.node.marks.some((mark) => mark.type.spec.code) &&
      !layout.root.resolve(previous.pos).parent.type.spec.code;
    const replaced = probed(unit, unit.pos, end, put, slash, unit.letter);
    const found =
      replaced >= 0 || unit.node.isBlock ? replaced : probed(unit, unit.pos, unit.pos, text, slash);
    if (found < 0) throw new Error(OUTSIDE_REFUSAL);
    return found;
  };
  const endOf = (at: number): number => {
    const unit = units.at(at)!;
    if (!unit.node.isTextblock) return startOf(at) + 1;
    const content = contentOf(unit);
    if (content >= 0) return content;
    return at > base(unit.block) ? endOf(at - 1) : layout.chunks[unit.block]!.start;
  };
  const firstIn = (block: number, test: (at: number) => boolean) => {
    let [low, high] = [base(block), base(block + 1)];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  return [
    firstIn(match.first, (at) => endOf(at) > match.start),
    firstIn(match.last, (at) => startOf(at) >= match.end),
  ];
}

function matched(before: Units, wanted: Units, reverse: boolean, alike = same): number {
  const least = Math.min(before.length, wanted.length);
  let kept = 0;
  while (kept < least) {
    const left = before.at(reverse ? before.length - 1 - kept : kept)!;
    const right = wanted.at(reverse ? wanted.length - 1 - kept : kept)!;
    if (!alike(left, right)) break;
    // Marks are constant within each text node. Skip identical text only
    // when both comparisons start at the same edge of their nodes.
    const text = left.node.text;
    const edge = reverse && text ? text.length - 1 : 0;
    if (text && left.offset === edge && right.offset === edge && text === right.node.text)
      kept += text.length;
    else kept += 1;
  }
  return kept;
}

function middleOf(
  before: Units,
  wanted: Units,
  from: number,
  to: number,
  alike = same,
): Kept | null {
  const [n, m] = [before.length, wanted.length];
  const least = Math.min(n, m);
  let p = matched(before, wanted, false, alike);
  if (p > 0 && /[\uD800-\uDBFF]/u.test(before.at(p - 1)!.letter ?? "")) p -= 1;
  let s = matched(before, wanted, true, alike);
  if (s > 0 && /[\uDC00-\uDFFF]/u.test(before.at(n - s)!.letter ?? "")) s -= 1;
  const keep = keepOf(before, from);
  if (p < keep || s < n - to || m < keep + n - to) return null;
  p = Math.min(p, least - (n - to));
  s = Math.min(s, least - p);
  if (p + s === least && n !== m) {
    const [long, size] = n > m ? [before, n] : [wanted, m];
    let most = 0;
    while (most < p - keep && alike(long.at(p - 1 - most)!, long.at(size - s - 1 - most)!))
      most += 1;
    for (let slid = 0; slid <= most; slid++)
      if (isLine(long, p - slid) && isLine(long, size - s - slid))
        return { p: p - slid, s: s + slid };
  }
  return { p, s };
}

const keepOf = (before: Units, from: number) =>
  from > 0 && before.at(from - 1)!.node.isBlock ? from - 1 : from;

function wholeLines(before: Units, wanted: Units, { p, s }: Kept, least: Kept): Kept | null {
  const [n, m] = [before.length, wanted.length];
  while (p > 0 && !(isLine(before, p) && isLine(wanted, p))) p -= 1;
  while (s > 0 && !(isLine(before, n - s) && isLine(wanted, m - s))) s -= 1;
  return p >= least.p && s >= least.s ? { p, s } : null;
}

function columnsChanged(root: ProseMirrorNode, target: ProseMirrorNode): boolean {
  const columnsOf = (node: ProseMirrorNode) => {
    const columns: number[] = [];
    node.descendants((each) => {
      if (each.type.spec.tableRole === "table") columns.push(each.firstChild?.childCount ?? 0);
    });
    return columns;
  };
  const [was, now] = [columnsOf(root), columnsOf(target)];
  return was.length === now.length && was.some((count, at) => count !== now[at]);
}

const tried = (transform: Transform, step: Step) =>
  unlessRangeError(() => !transform.maybeStep(step).failed, false);

function eachLine(root: ProseMirrorNode, visit: (line: ProseMirrorNode, pos: number) => void) {
  root.descendants((node, pos) => {
    if (node.isBlock && (node.isTextblock || node.isLeaf)) visit(node, pos);
    return !node.isTextblock;
  });
}

function linesOf(root: ProseMirrorNode): ProseMirrorNode[] {
  const lines: ProseMirrorNode[] = [];
  eachLine(root, (line) => lines.push(line));
  return lines;
}

const holdsMarkup = (node: ProseMirrorNode): boolean =>
  (node.isText
    ? keepsMarkup(node)
    : [node, ...node.marks].every((each) => keepsAttrs(each.type, each.attrs))) &&
  node.children.every(holdsMarkup);

const TABLE_PARTS = new Set(["row", "cell", "header_cell"]);

function withLines(node: ProseMirrorNode, lines: ProseMirrorNode[], at = { next: 0 }) {
  if (node.isTextblock || node.isLeaf) return lines[at.next++]!;
  const children: ProseMirrorNode[] = [];
  node.forEach((child) => children.push(withLines(child, lines, at)));
  return node.type.createChecked(node.attrs, children, node.marks);
}

function widened(root: ProseMirrorNode, from: number, to: number): number {
  const $from = root.resolve(from);
  let depth = $from.depth;
  for (; depth > 0 && from === $from.start(depth) && $from.after(depth) <= to; depth--)
    from = $from.before(depth);
  return from;
}

function stepsTo(
  root: ProseMirrorNode,
  target: ProseMirrorNode,
  before: Units,
  wanted: Units,
  { p, s }: Kept,
  early: boolean,
): Transform | null {
  const transform = new Transform(root);
  const [n, m] = [before.length, wanted.length];
  const whole =
    isLine(before, p) && isLine(wanted, p) && isLine(before, n - s) && isLine(wanted, m - s);
  const lifted = (doc: ProseMirrorNode, pos: number) => {
    const $pos = doc.resolve(pos);
    for (let depth = $pos.depth; depth > 0 && pos === $pos.start(depth); depth--) {
      if (!TABLE_PARTS.has($pos.node(depth).type.spec.tableRole)) break;
      pos = $pos.before(depth);
    }
    return pos;
  };
  const at = (units: Units, doc: ProseMirrorNode, gap: number) =>
    whole
      ? lifted(doc, units.at(gap)?.pos ?? doc.content.size)
      : gap === 0
        ? 0
        : after(units.at(gap - 1)!);
  const lines = linesOf(target);
  const kind = (node: ProseMirrorNode, pos: number, want: ProseMirrorNode | undefined) => {
    if (!want || node.isLeaf || node.sameMarkup(want) || !want.type.validContent(node.content))
      return;
    const wrap = Fragment.from(want.type.create(want.attrs, null, want.marks));
    const end = pos + node.nodeSize;
    tried(
      transform,
      new ReplaceAroundStep(pos, end, pos + 1, end - 1, new Slice(wrap, 0, 0), 1, true),
    );
  };
  const kinds = () => {
    let index = 0;
    eachLine(transform.doc, (line, pos) => kind(line, pos, lines[index++]));
  };
  if (early) {
    const shift = lines.length - linesOf(root).length;
    let line = 0;
    before.runs.forEach(({ node, pos, start: index }) => {
      if (!node.isBlock) return;
      kind(node, pos, index < p ? lines[line] : index >= n - s ? lines[line + shift] : undefined);
      line += 1;
    });
  }
  const slice = target.slice(at(wanted, target, p), at(wanted, target, m - s));
  const [from, to] = [at(before, root, p), at(before, root, n - s)];
  transform.replace(whole && slice.size === 0 ? widened(root, from, to) : from, to, slice);
  const now = unitsOf(transform.doc);
  if (now.length !== m || matched(now, wanted, false) !== m) return null;
  kinds();
  const rebuilt = unlessRangeError(() => withLines(target, linesOf(transform.doc)), null);
  if (!rebuilt) return null;
  const start = transform.doc.content.findDiffStart(rebuilt.content);
  if (start !== null) {
    const { a, b } = diffEnds(transform.doc, rebuilt, start);
    if (!tried(transform, new ReplaceStep(start, a, rebuilt.slice(start, b)))) return null;
  }
  kinds();
  return transform;
}

const unmarked = (node: ProseMirrorNode) =>
  Fragment.fromArray(node.children.map((child) => (child.isText ? child.mark([]) : child)));

function readsAsAsked(
  result: ProseMirrorNode,
  target: ProseMirrorNode,
  before: Units,
  wanted: Units,
  { p, s }: Kept,
): boolean {
  const shown = linesOf(result);
  const lines = linesOf(target);
  if (shown.length !== lines.length) return false;
  const wasCode = wanted.runs
    .filter(({ node }) => node.isBlock)
    .map(({ start: at }) =>
      at < p ? at : at >= wanted.length - s ? at - wanted.length + before.length : -1,
    )
    .map((at) => at >= 0 && before.at(at)!.node.type.spec.code === true);
  const expected = lines.map((line, index) => {
    const read = shown[index]!;
    const kept = wasCode[index] && read.sameMarkup(line) && unmarked(read).eq(unmarked(line));
    return kept ? read : line;
  });
  return unlessRangeError(
    () => withoutLiteral(result).eq(withoutLiteral(withLines(target, expected))),
    false,
  );
}
