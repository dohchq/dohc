import { utf8ByteLength } from "@dohc/live-session-contract/limits";
import type { MarkType, NodeType, Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { SequenceElement } from "./bodySequenceReading.js";
import {
  shapeOf,
  whole,
  flattenBody,
  keepsMarkup,
  leavesOfSequence,
  recordsOfContainer,
  startingRecords,
  writtenLeaves,
  type SequenceAttrs,
} from "./bodySequenceGrammar.js";
import {
  BLOCK_ELEMENT,
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  MAX_SEQUENCE_DEPTH,
} from "./bodySequenceStore.js";
import { astralLetters, keySorts, type NewNoteCounts } from "./liveValidationPolicy.js";
import { storedMarkAttrs } from "./linkSpelling.js";

export { storedMarkAttrs };

/**
 * A container as a writer holds it. Neighbouring lines in one container hold the same object, so
 * two objects with one id are one id on two containers.
 */
export type BodyContainer = {
  id: string;
  type: string;
  /** For a container the change makes: the attributes it starts with. */
  starts?: SequenceAttrs;
  /** For a container the change gives a fresh id: the id whose records it takes. */
  copies?: string;
  /** Record changes to write, by attribute name, with "" for the type. */
  changes: Map<string, unknown>;
};

/** One leaf block of a note's body, as a writer reads it. */
export type BodyLine = {
  /** Null for a line that is read with no boundary of its own. */
  boundary: Y.XmlElement | null;
  /**
   * Why the line has no boundary: it is the text before the first boundary ("start"), a list
   * item's added first paragraph ("item"), or the paragraph after a block that cannot hold its
   * content ("spill"). Empty for a line with a boundary.
   */
  bare: "" | "start" | "item" | "spill";
  /** Where the line's content starts in the sequence. For "item", where its boundary would go. */
  start: number;
  /** What the line holds, in UTF-16 units, with U+FFFC for each inline item. */
  text: string;
  /** The line's kind as it reads. */
  type: string;
  /** The boundary's attributes as stored. None for a line with no boundary. */
  attrs: SequenceAttrs;
  /** The containers the line is in, outermost first. */
  path: BodyContainer[];
  /** The ids of those containers as the line was read. */
  ids: string[];
  /** For "item" and "spill": the line whose boundary the line is read from. */
  owner?: BodyLine;
};

type BodyWrites = {
  records: Map<string, unknown>;
  attributes: Map<Y.XmlElement, SequenceAttrs>;
};

export type Planned = Pick<BodyLine, "boundary" | "path" | "ids">;

export const isList = (type: string | undefined) =>
  type === "bulletList" || type === "orderedList" || type === "taskList";
export const isItem = (type: string | undefined) => type === "listItem" || type === "taskItem";
export const isBox = (type: string | undefined) => type === "blockquote" || type === "callout";
function plain(value: unknown): unknown {
  const one = whole(value);
  if (Array.isArray(one)) return Array.from(one, plain);
  if (typeof one !== "object" || one === null) return one;
  const built = Object.getPrototypeOf(one) as unknown;
  if (built !== Object.prototype && built !== null) return one;
  return Object.fromEntries(Object.entries(one).map(([key, held]) => [key, plain(held)]));
}

export function same(left: unknown, right: unknown): boolean {
  const one = whole(left);
  const other = whole(right);
  if (one === other) return true;
  if (typeof one !== "object" || typeof other !== "object" || one === null || other === null)
    return false;
  if (Array.isArray(one) !== Array.isArray(other)) return false;
  if (Array.isArray(one) && one.length !== (other as unknown[]).length) return false;
  const keys = Object.keys(one);
  return (
    keys.length === Object.keys(other).length &&
    keys.every(
      (key) =>
        Object.hasOwn(other, key) &&
        same((one as SequenceAttrs)[key], (other as SequenceAttrs)[key]),
    )
  );
}

const INLINE_ITEM = "\uFFFC";
const HIGH_HALF = /[\uD800-\uDBFF]/;
const LOW_HALF = /[\uDC00-\uDFFF]/;
/** Matches letters that hold half of a surrogate pair. No writer puts such letters in. */
export const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const splitsALetter = (text: string, offset: number) =>
  HIGH_HALF.test(text.charAt(offset - 1)) && LOW_HALF.test(text.charAt(offset));

function attributesOf(element: Y.XmlElement): SequenceAttrs {
  const entries: [string, unknown][] = [];
  element._map.forEach((item, key) => {
    if (!item.deleted) entries.push([key, item.content.getContent()[item.length - 1]]);
  });
  return Object.fromEntries(entries);
}

/**
 * The lines of a note's body, in order, for a writer to change: one for each boundary, and one
 * for each block that is read with no boundary of its own. A body that holds nothing is one empty
 * line with no boundary.
 */
export function readBody(schema: Schema, doc: Y.Doc): BodyLine[] {
  const records = doc.getMap(BODY_CONTAINERS_FIELD);
  const shape = shapeOf(schema);
  const lines: BodyLine[] = [];
  let above: BodyContainer[] = [];
  let row = { boundary: null as Y.XmlElement | null, start: 0, text: "", items: [] as string[] };
  let at = 0;

  const close = () => {
    if (row.boundary === null && row.text === "") return;
    const attrs = row.boundary ? attributesOf(row.boundary) : {};
    const leaf = leavesOfSequence(schema, [{ boundary: attrs }], records)[0]!;
    const node = schema.nodes[leaf.type];
    const block = shape.leafBlock(node) ? node : shape.paragraph;
    const type = block.name;
    const frames = row.boundary ? leaf.path : [];
    while (frames.length > 0 && !shape.children.get(schema.nodes[frames.at(-1)!.type]!)?.has(block))
      frames.pop();
    let shared = true;
    const path = frames.map((frame, depth): BodyContainer => {
      shared &&= above[depth]?.id === frame.id;
      return shared ? above[depth]! : { id: frame.id, type: frame.type, changes: new Map() };
    });
    const ids = path.map((container) => container.id);
    const { boundary, start } = row;
    const stored: BodyLine = {
      boundary,
      bare: boundary ? "" : "start",
      start,
      text: row.text,
      type,
      attrs,
      path,
      ids,
    };
    path.forEach((container, depth) => {
      const itsFirstIsThis = depth === path.length - 1 && type === "paragraph";
      if (above[depth] === container || !isItem(container.type) || itsFirstIsThis) return;
      lines.push({
        boundary: null,
        bare: "item",
        start: start - 1,
        text: "",
        type: "paragraph",
        attrs: {},
        path: path.slice(0, depth + 1),
        ids: ids.slice(0, depth + 1),
        owner: stored,
      });
    });
    const held = shape.children.get(block)!;
    const refused = row.items.findIndex((name) => name !== "" && !held.has(schema.nodes[name]!));
    const cut = refused < 0 ? row.text.length : refused;
    stored.text = row.text.slice(0, cut);
    lines.push(stored);
    if (cut < row.text.length)
      lines.push({
        boundary: null,
        bare: "spill",
        start: start + cut,
        text: row.text.slice(cut),
        type: "paragraph",
        attrs: {},
        path: [...path],
        ids: [...ids],
        owner: stored,
      });
    above = path;
  };

  for (let item = doc.getText(BODY_SEQUENCE_FIELD)._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const element = item.content instanceof Y.ContentType ? item.content.type : null;
    if (element instanceof Y.XmlElement && element.nodeName === BLOCK_ELEMENT) {
      close();
      row = { boundary: element, start: at + 1, text: "", items: [] };
    } else if (item.content instanceof Y.ContentString) {
      row.text += item.content.str;
      for (let unit = 0; unit < item.length; unit++) row.items.push("text");
    } else {
      const name = element instanceof Y.XmlElement ? element.nodeName : "";
      row.text += INLINE_ITEM.repeat(item.length);
      for (let unit = 0; unit < item.length; unit++)
        row.items.push(shape.inlineItem(schema.nodes[name]) ? name : "");
    }
    at += item.length;
  }
  close();
  if (lines.length === 0)
    lines.push({
      boundary: null,
      bare: "start",
      start: 0,
      text: "",
      type: "paragraph",
      attrs: {},
      path: [],
      ids: [],
    });
  return lines;
}

/** What a change touches, by line. A line is one leaf block of the note, with or without a boundary. */
export type TouchedLines<Line> = {
  /** Lines the change edits: it puts in or takes out a letter, an inline item, a mark or a kind. */
  edits?: readonly (Line | undefined)[];
  /** Lines the change deletes, ends, splits, moves or changes the kind of, when that can alter the paragraph read after one from its boundary. */
  after?: readonly (Line | undefined)[];
  /** Lines the change deletes, splits at their start, moves or changes the kind of, when that can alter the first paragraph a list item adds above one. */
  above?: readonly (Line | undefined)[];
};

/**
 * The lines read with no boundary of their own that get one before a change is written, as
 * section 4 of the format says: each such line the change edits, the paragraph after each line
 * in `after`, and each list item's added first paragraph above a line in `above`.
 */
export function linesGiven<Line extends { bare: string; owner?: Line | undefined }>(
  lines: readonly Line[],
  touched: TouchedLines<Line>,
): Line[] {
  const edits = new Set(touched.edits);
  const after = new Set(touched.after);
  const above = new Set(touched.above);
  return lines.filter(
    (line) =>
      line.bare !== "" &&
      (edits.has(line) ||
        (line.bare === "spill" && after.has(line.owner)) ||
        (line.bare === "item" && above.has(line.owner))),
  );
}

export function writesOf(
  schema: Schema,
  doc: Y.Doc,
  read: Planned[],
  freshId: () => string,
): BodyWrites | null {
  const stored = doc.getMap(BODY_CONTAINERS_FIELD);
  const lines = read.filter((line) => line.boundary !== null);
  const placed = new Set<BodyContainer>();
  let asHeld: BodyContainer[] = [];
  let asWritten: BodyContainer[] = [];
  for (const line of lines) {
    let shared = true;
    const path = line.path.map((container, depth): BodyContainer => {
      shared &&= asHeld[depth] === container;
      if (shared) return asWritten[depth]!;
      if (!placed.has(container)) {
        placed.add(container);
        return container;
      }
      const laterHalf = { ...container, id: freshId(), changes: new Map<string, unknown>() };
      if (!container.starts) laterHalf.copies = container.copies ?? container.id;
      return laterHalf;
    });
    asHeld = line.path;
    asWritten = path;
    line.path = path;
  }

  let above: BodyContainer[] = [];
  for (const line of lines) {
    const depth = line.path.findIndex((container, at) => container !== above[at]);
    const here = line.path[depth];
    if (here && above[depth]?.id === here.id) {
      here.copies ??= here.id;
      here.id = freshId();
    }
    above = line.path;
  }

  for (const { path } of lines)
    path.forEach((container, depth) => {
      if (!path.slice(0, depth).some((outer) => outer.id === container.id)) return;
      if (!container.starts) container.copies ??= container.id;
      container.id = freshId();
    });

  const held = [...new Set(lines.flatMap((line) => line.path))];
  const holders = new Map<string, number>();
  for (const { id } of held) holders.set(id, (holders.get(id) ?? 0) + 1);
  for (const container of held) {
    const onTwo = holders.get(container.id)! > 1;
    if (onTwo && container.changes.size > 0 && !container.starts && !container.copies) {
      holders.set(container.id, holders.get(container.id)! - 1);
      container.copies = container.id;
      container.id = freshId();
    }
  }

  const writes: BodyWrites = { records: new Map(), attributes: new Map() };
  for (const container of held) {
    const { id, type, starts, copies, changes } = container;
    if (starts || copies)
      for (const [key, value] of recordsOfContainer(schema, { id, type, attrs: starts ?? {} }))
        writes.records.set(key, value);
    if (copies)
      stored.forEach((value, key) => {
        if (key === copies || key.startsWith(`${copies}.`))
          writes.records.set(id + key.slice(copies.length), value);
      });
    for (const [name, value] of changes)
      writes.records.set(name === "" ? id : `${id}.${name}`, value);
  }

  for (const line of lines) {
    const ids = line.path.map((container) => container.id);
    if (ids.length > MAX_SEQUENCE_DEPTH) return null;
    if (!same(ids, line.ids)) writes.attributes.set(line.boundary!, { path: ids });
  }
  return writes;
}

export type BodyChange = {
  boundary?: { index: number; path: string[] };
  index: number;
  length: number;
  runs: readonly LetterRun[];
};

export type LetterRun = { letters: string; marks: SequenceAttrs };

/**
 * Replace `length` letters at an offset of a line with `runs`, each with its marks, in one change.
 * Refused where it would cut a surrogate pair or reach past the line.
 */
export function replaceLetters(
  schema: Schema,
  doc: Y.Doc,
  at: number,
  offset: number,
  length: number,
  runs: readonly LetterRun[],
): BodyChange | null {
  const line = readBody(schema, doc)[at];
  if (!line || length < 1 || offset < 0 || offset + length > line.text.length) return null;
  if (splitsALetter(line.text, offset) || splitsALetter(line.text, offset + length)) return null;
  if (runs.some(({ letters }) => LONE_HALF.test(letters))) return null;
  // A line without a boundary gains one unit before its first letter.
  return {
    ...(line.boundary ? {} : { boundary: { index: line.start, path: line.ids } }),
    index: line.start + offset + (line.boundary ? 0 : 1),
    length,
    runs,
  };
}

export function formattingAt(sequence: Y.Text, index: number): Record<string, unknown> {
  const marks = new Map<string, unknown>();
  let passed = 0;
  for (let item = sequence._start; item !== null && passed < index; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentFormat) {
      if (item.content.value === null) marks.delete(item.content.key);
      else marks.set(item.content.key, item.content.value);
    } else if (item.countable) passed += item.length;
  }
  return Object.fromEntries(marks);
}

/** The origin `writeBody` gives the change that makes a line's boundary, unless told another. */
export const GIVEN_BOUNDARY = Symbol("a boundary for a line that had none");

/**
 * Write one change as the writer whose origin is `origin`. The boundaries the change gives to
 * lines that had none are written first, in a change of their own with the origin `given`; the
 * rest follows in one change. No history may follow `given`: undo then leaves those boundaries,
 * what someone else typed in such a line stays in it, and undoing the rest puts every boundary
 * back as it was. It throws inside an open transaction, where Yjs would write the two changes as
 * one. It stores plain data: a BigInt it is given is stored as the number it reads as.
 */
export function writeBody(
  doc: Y.Doc,
  change: BodyChange,
  origin: unknown,
  given: unknown = GIVEN_BOUNDARY,
): void {
  if (doc._transaction !== null)
    throw new Error(
      "writeBody cannot run inside an open transaction: its two changes would be written as one, and undo would take away the boundary it gives a line.",
    );
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const { boundary, index, length, runs } = change;
  if (boundary) {
    doc.transact(() => {
      const element: SequenceElement = new Y.XmlElement(BLOCK_ELEMENT);
      element.setAttribute("type", "paragraph");
      element.setAttribute("path", boundary.path);
      sequence.insertEmbed(boundary.index, element, formattingAt(sequence, boundary.index));
    }, given);
  }
  doc.transact(() => {
    sequence.delete(index, length);
    let at = index;
    for (const { letters, marks } of runs) {
      sequence.insert(at, letters, plain(marks) as SequenceAttrs);
      at += letters.length;
    }
  }, origin);
}

type Read = { values: number; bytes: number };

function stored(read: Read, value: unknown): void {
  read.values++;
  if (typeof value === "string") read.bytes += utf8ByteLength(value);
  else if (Array.isArray(value)) for (const held of value) stored(read, held);
  else if (typeof value === "object" && value !== null)
    for (const [key, held] of Object.entries(value)) {
      read.bytes += utf8ByteLength(key);
      stored(read, held);
    }
}

const SEQUENCE_NAME_BYTES = utf8ByteLength(BODY_SEQUENCE_FIELD);
const CONTAINERS_NAME_BYTES = utf8ByteLength(BODY_CONTAINERS_FIELD);
const BOUNDARY_NAME_BYTES = utf8ByteLength(BLOCK_ELEMENT);

type Kind = { structs: number; keyBytes: number; nameBytes: number };

/**
 * What a note stores more once `writeNewBody` writes `body` into it with `idFor`, counted as the
 * save's check and the engine's Markdown writer count it, or null when the note would not read
 * as `body`:
 * - a line sits in more containers than a note holds;
 * - a container holds no line, or a node holds what its kind does not allow;
 * - a block or an inline item carries a mark;
 * - an attribute holds a value its rule does not keep (2.3), such as a row height over the
 *   limit or a callout type with a line break;
 * - a letter of inline code carries another mark, such as a link.
 *
 * The engine's Markdown writer spends a node on each path entry of each line, each container,
 * line, text run, mark of a run, inline item, attribute and column width, and on the one empty
 * line of a note with none. It counts the bytes of each path entry, kind and string it reads, and
 * a run's marks each time it reads them: when it reaches the run, when it starts the run, and when
 * it compares them with the run before of as many marks.
 */
export function newBodyWeight(
  schema: Schema,
  body: ProseMirrorNode,
  idFor: (container: ProseMirrorNode, index: number) => string,
): NewNoteCounts | null {
  if (body.childCount > 0 && !body.type.validContent(body.content)) return null;
  const kinds = new Map<NodeType | MarkType, Kind>();
  const kind = (type: NodeType | MarkType, made: () => Omit<Kind, "nameBytes">) => {
    let known = kinds.get(type);
    if (known === undefined)
      kinds.set(type, (known = { ...made(), nameBytes: utf8ByteLength(type.name) }));
    return known;
  };
  const keyBytes = (keys: Iterable<string>, prefix = "") => {
    let bytes = 0;
    for (const key of keys) bytes += utf8ByteLength(prefix + key);
    return bytes;
  };
  let structs = 0;
  let elements = 0;
  let engineNodes = 0;
  let engineBytes = 0;
  let containers = 0;
  let rootEntries = 0;
  let sorted = 0;
  let astral = 0;
  const read: Read = { values: 0, bytes: 0 };
  const marked: Read = { values: 0, bytes: 0 };
  const attributes = (attrs: ProseMirrorNode["attrs"]) => {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "type" || key === "path") continue;
      stored(read, value);
      sorted += keySorts(value);
      engineNodes++;
      if (typeof value === "string") engineBytes += utf8ByteLength(value);
      else if (Array.isArray(value)) engineNodes += value.length;
    }
  };
  const line = (child: ProseMirrorNode, depth: number, pathBytes: number): boolean => {
    if (!child.type.validContent(child.content)) return false;
    const leaf = kind(child.type, () => {
      const keys = new Set([...Object.keys(child.attrs), "type", "path"]);
      return { structs: 1 + keys.size, keyBytes: keyBytes(keys) };
    });
    structs += leaf.structs;
    elements++;
    read.bytes += BOUNDARY_NAME_BYTES + leaf.keyBytes + leaf.nameBytes + pathBytes;
    read.values += 2 + depth;
    engineNodes += 1 + depth;
    engineBytes += leaf.nameBytes + pathBytes;
    attributes(child.attrs);
    const unmarked = child.type.spec.marks === "";
    let before = -1;
    for (let piece = 0; piece < child.childCount; piece++) {
      const inline = child.child(piece);
      if (!keepsMarkup(inline)) return false;
      if (!inline.isText) {
        const atom = kind(inline.type, () => {
          const keys = Object.keys(inline.attrs);
          return { structs: 1 + keys.length, keyBytes: keyBytes(keys) };
        });
        structs += atom.structs;
        elements++;
        read.bytes += atom.nameBytes + atom.keyBytes;
        engineNodes++;
        engineBytes += atom.nameBytes;
        attributes(inline.attrs);
        before = -1;
        continue;
      }
      const letters = utf8ByteLength(inline.text ?? "");
      astral += astralLetters(inline.text ?? "");
      const marks = inline.marks;
      structs += 1 + 2 * marks.length;
      read.bytes += letters;
      engineBytes += letters;
      if (unmarked) {
        if (before === -1) engineNodes++;
        before = 0;
        continue;
      }
      let markBytes = 0;
      engineNodes++;
      for (const mark of marks) {
        const attrs = storedMarkAttrs(mark.type.name, mark.attrs);
        marked.bytes += 2 * kind(mark.type, () => ({ structs: 0, keyBytes: 0 })).nameBytes;
        marked.values++;
        stored(marked, attrs);
        sorted += keySorts(attrs);
        engineNodes++;
        for (const value of Object.values(attrs)) {
          engineNodes++;
          if (typeof value === "string") markBytes += utf8ByteLength(value);
        }
      }
      engineBytes += (before === marks.length ? 3 : 2) * markBytes;
      before = marks.length;
    }
    return true;
  };
  const holds = (node: ProseMirrorNode, depth: number, pathBytes: number): boolean => {
    for (let at = 0; at < node.childCount; at++) {
      const child = node.child(at);
      if (!keepsMarkup(child)) return false;
      if (child.isTextblock || child.isLeaf) {
        if (!line(child, depth, pathBytes)) return false;
        continue;
      }
      if (
        depth === MAX_SEQUENCE_DEPTH ||
        child.childCount === 0 ||
        !child.type.validContent(child.content)
      )
        return false;
      const starting = startingRecords(schema, child.type.name);
      const container = kind(child.type, () => ({
        structs: 1 + starting.size,
        keyBytes: (1 + starting.size) * CONTAINERS_NAME_BYTES + keyBytes(starting.keys(), "."),
      }));
      const idBytes = utf8ByteLength(idFor(child, containers++));
      structs += container.structs;
      rootEntries += container.structs;
      read.bytes += container.keyBytes + container.structs * idBytes + container.nameBytes;
      read.values++;
      for (const [key, fallback] of starting) {
        const value = Object.hasOwn(child.attrs, key) ? child.attrs[key] : fallback;
        stored(read, value);
        sorted += keySorts(value);
      }
      engineNodes++;
      engineBytes += container.nameBytes;
      for (const value of Object.values(child.attrs)) {
        engineNodes++;
        if (typeof value === "string") engineBytes += utf8ByteLength(value);
        else if (Array.isArray(value)) engineNodes += value.length;
      }
      if (!holds(child, depth + 1, pathBytes + idBytes)) return false;
    }
    return true;
  };
  if (!holds(body, 0, 0)) return null;
  if (elements === 0) engineNodes++;
  else read.bytes += SEQUENCE_NAME_BYTES;
  return {
    structs,
    elements,
    rootEntries,
    keySorts: sorted,
    astral,
    values: read.values,
    markValues: marked.values,
    bytes: read.bytes,
    markBytes: marked.bytes,
    engineNodes,
    engineBytes,
  };
}

/**
 * Write a whole document as the body of a new note, in one change. Every line gets a boundary
 * with its kind, every attribute of its kind and its path, and every container gets its type
 * record and a record for every attribute of every kind it can become. `idFor` names each
 * container, and no two may share a name. A document with no block writes no item: the note reads
 * as one empty line with no boundary, so the first change to it gives that line its boundary in a
 * change of its own first (section 4). No other line is read with no boundary of its own.
 *
 * It throws for a note whose body already holds an item or a record, and a `RangeError` for a
 * line that sits in more containers than a note holds. It writes what a note stores, so the note
 * reads as `body` only where `newBodyWeight` says so.
 */
export function writeNewBody(
  schema: Schema,
  doc: Y.Doc,
  body: ProseMirrorNode,
  idFor: (container: ProseMirrorNode, index: number) => string,
  origin?: unknown,
): void {
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const records = doc.getMap(BODY_CONTAINERS_FIELD);
  if (sequence._start !== null || records._map.size > 0)
    throw new Error("writeNewBody writes the body of a new note, and this note already holds one.");
  const leaves = flattenBody(body, idFor);
  const written = writtenLeaves(schema, leaves);
  const element = (name: string, attrs: SequenceAttrs) => {
    const made = new Y.XmlElement(name);
    for (const [key, value] of Object.entries(attrs))
      made.setAttribute(key, plain(value) as string);
    return made;
  };
  const pieces: { insert: string | Y.XmlElement; attributes: unknown }[] = [];
  for (const [at, leaf] of leaves.entries()) {
    pieces.push({ insert: element(BLOCK_ELEMENT, written.boundaries[at]!), attributes: {} });
    for (const piece of leaf.inline)
      pieces.push(
        "text" in piece
          ? { insert: piece.text, attributes: plain(piece.marks) }
          : { insert: element(piece.atom, piece.attrs), attributes: {} },
      );
  }
  doc.transact(() => {
    for (const [key, value] of written.containers) records.set(key, plain(value));
    sequence.applyDelta(pieces);
  }, origin);
}
